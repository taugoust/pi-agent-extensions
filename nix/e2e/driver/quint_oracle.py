"""The Quint system model (spec/system/system.qnt) as a step-by-step oracle.

It runs the Quint REPL. An action that is enabled returns true and moves the model. A
disabled one returns false and changes nothing. Queries evaluate model expressions.
"""

from __future__ import annotations

import json
import os
import select
import subprocess
import time
from pathlib import Path


class QuintError(RuntimeError):
    pass


class Oracle:
    PROMPT = "\n>>> "

    def __init__(self, quint: str, spec: str, module: str = "system", file: str = "system.qnt"):
        directory = Path(spec) / "system"
        self.log: list[tuple[str, str]] = []
        self.process = subprocess.Popen(
            [quint, "-r", f"{file}::{module}"], cwd=directory, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env={**os.environ, "NO_COLOR": "1"})
        self._read(120)
        if not self.act("init"):
            raise QuintError("the model's init failed")

    def _read(self, timeout: float) -> str:
        out = b""
        deadline = time.monotonic() + timeout
        while not out.endswith(self.PROMPT.encode()) and not out.endswith(b">>> "):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise QuintError(f"Quint REPL did not answer: {out[-500:]!r}")
            ready, _, _ = select.select([self.process.stdout], [], [], remaining)
            if ready:
                chunk = os.read(self.process.stdout.fileno(), 65536)
                if not chunk:
                    raise QuintError(f"Quint REPL exited: {out[-500:]!r}")
                out += chunk
        return out.decode(errors="replace").rsplit(">>> ", 1)[0].strip()

    def eval(self, expression: str, timeout: float = 60) -> str:
        self.process.stdin.write(expression.encode() + b"\n")
        self.process.stdin.flush()
        answer = self._read(timeout)
        if "error" in answer.lower().split("\n", 1)[0]:
            raise QuintError(f"{expression}: {answer[:500]}")
        return answer

    def act(self, action: str) -> bool:
        """Apply an action if the model allows it."""
        answer = self.eval(action)
        first = answer.split("\n", 1)[0].strip()
        if first not in {"true", "false"}:
            raise QuintError(f"{action}: unexpected answer {answer[:300]!r}")
        self.log.append((action, first))
        return first == "true"

    def holds(self, predicate: str) -> bool:
        answer = self.eval(predicate).strip()
        if answer not in {"true", "false"}:
            raise QuintError(f"{predicate}: unexpected answer {answer[:300]!r}")
        return answer == "true"

    def holds_many(self, predicates: list[str]) -> list[bool]:
        """Evaluate pure guards together without a REPL round trip for each one."""
        answer = self.eval("[" + ", ".join(predicates) + "]")
        try:
            values = json.loads(answer)
        except json.JSONDecodeError as error:
            raise QuintError(f"guard batch returned {answer[:300]!r}") from error
        if (not isinstance(values, list) or len(values) != len(predicates)
                or any(type(value) is not bool for value in values)):
            raise QuintError(f"guard batch returned {answer[:300]!r}")
        return values

    def value(self, expression: str) -> str:
        return self.eval(expression).strip().strip('"')

    def close(self) -> None:
        try:
            self.process.stdin.write(b".exit\n")
            self.process.stdin.flush()
            self.process.wait(5)
        except (OSError, subprocess.TimeoutExpired):
            self.process.kill()
