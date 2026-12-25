"""Shared end-to-end driver. It runs inside the VM as the test user.

The scripted provider writes one request file per model call and waits for a reply
(see subagent/tui-worker-test-provider.ts). An Agent plays the model of one Pi: the
parent, a worker or a Goal coordinator. Scenarios drive real tool calls through it and
check the liveness rules:

- every tool operation finishes or returns an error within its deadline,
- every job or worker completion wakes its owner, or a visible error reaches it,
- nothing is refused silently.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

CFG = json.loads(Path("/etc/pae-e2e/env.json").read_text())
HOME = Path("/home/alice")
AGENT_DIR = HOME / ".pi" / "agent"
WORK = HOME / "work"
RESULTS = HOME / "e2e-results"

# Deadlines in seconds. A tool call that takes longer is a liveness failure. They are
# generous for a loaded CI VM. The point is that nothing hangs.
DEADLINES = {
    "subagent.launch": 90,
    "subagent.list": 20,
    "subagent.tasks": 20,
    "subagent.status": 20,
    "subagent.output": 20,
    "subagent.result": 30,
    "subagent.prompt": 45,
    "subagent.cancel": 60,
    "subagent.resume": 90,
    "subagent.reap": 60,
    "subagent.yield": 20,
    "background_job": 30,
    "guidance": 30,
    "request_guidance": 30,
    "notify_parent": 20,
    "task_outcome": 60,
    "goal_manage": 60,
    "default": 60,
}
# A completion must wake its owner, or a visible error must reach it, within this time.
WAKE_DEADLINE = 60


class Violation(AssertionError):
    """A liveness rule or a model rule did not hold."""


def now() -> float:
    return time.monotonic()


def log(*parts: Any) -> None:
    print(time.strftime("%H:%M:%S"), *parts, flush=True)


def run(cmd: list[str] | str, check: bool = True, timeout: float = 60, **kw) -> str:
    shell = isinstance(cmd, str)
    result = subprocess.run(
        cmd, shell=shell, capture_output=True, text=True, timeout=timeout, **kw
    )
    if check and result.returncode != 0:
        raise RuntimeError(f"{cmd!r} failed ({result.returncode}): {result.stderr.strip()}")
    return result.stdout


def wait_until(predicate: Callable[[], Any], timeout: float, what: str, every: float = 0.1):
    deadline = now() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if now() >= deadline:
            raise Violation(f"timed out after {timeout:.0f}s waiting for {what}")
        time.sleep(every)


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def mentions(value: Any, *needles: str) -> bool:
    text = value if isinstance(value, str) else json.dumps(value)
    return all(needle in text for needle in needles)


@dataclass
class Message:
    role: str
    text: str
    tool: str | None
    call_id: str | None
    is_error: bool
    details: Any
    request: int
    at: float

    def mentions(self, *needles: str) -> bool:
        return mentions(self.text, *needles) or mentions(self.details, *needles)

    @property
    def notices(self) -> list[dict]:
        """Structured harness notices carried by this message (a JSON array line)."""
        found = []
        for index, char in enumerate(self.text):
            if char == "[" and (index == 0 or self.text[index - 1] == "\n"):
                try:
                    value, _ = json.JSONDecoder().raw_decode(self.text[index:])
                except json.JSONDecodeError:
                    continue
                if isinstance(value, list):
                    found.extend(item for item in value if isinstance(item, dict))
        return found


@dataclass
class Request:
    n: int
    pid: int
    at: float
    tools: list[str]
    messages: list[Message]
    raw: dict

    def result_for(self, call_id: str) -> Message | None:
        return next((m for m in self.messages if m.call_id == call_id), None)


@dataclass
class Result:
    tool: str
    args: dict
    is_error: bool
    text: str
    details: Any
    elapsed: float

    @property
    def ok(self) -> bool:
        return not self.is_error

    def get(self, *path, default=None):
        value = self.details
        for key in path:
            if isinstance(value, dict) and key in value:
                value = value[key]
            elif (isinstance(value, list) and isinstance(key, int)
                  and -len(value) <= key < len(value)):
                value = value[key]
            else:
                return default
        return value

    def find(self, key: str) -> Any:
        """The first value stored under key anywhere in the details."""

        def visit(value):
            if isinstance(value, dict):
                if key in value:
                    return value[key]
                for item in value.values():
                    found = visit(item)
                    if found is not None:
                        return found
            elif isinstance(value, list):
                for item in value:
                    found = visit(item)
                    if found is not None:
                        return found
            return None

        return visit(self.details)

    def __repr__(self) -> str:
        state = "error" if self.is_error else "ok"
        return f"<{self.tool} {state} {self.elapsed:.1f}s {self.text[:300]!r}>"


def tool_call(name: str, args: dict) -> dict:
    return {"type": "toolCall", "name": name, "arguments": args}


class Agent:
    """Plays the model of one Pi through its channel directory."""

    def __init__(self, world: "World", channel: str):
        self.world = world
        self.channel = channel
        self.dir = world.channels / channel
        self.seen = 0
        self.pending: Request | None = None
        self.inbox: list[Message] = []
        self.requests: list[Request] = []
        self.lock = threading.RLock()
        self.thread: threading.Thread | None = None
        self.script_error: BaseException | None = None
        self.stop_script = threading.Event()
        self.results: list[Result] = []
        self.steps_done = threading.Event()
        self.marks: dict[str, float] = {}
        # Starts a turn when this Pi is idle and a tool call is needed, like a user prompt.
        self.on_idle: Callable[[], None] | None = None

    # ---------------------------------------------------------------- raw channel
    def _load(self, n: int) -> Request | None:
        raw = read_json(self.dir / f"req-{n}.json")
        if raw is None:
            return None
        messages = [
            Message(
                role=m.get("role", ""),
                text=m.get("text") or "",
                tool=m.get("toolName"),
                call_id=m.get("toolCallId"),
                is_error=bool(m.get("isError")),
                details=m.get("details"),
                request=n,
                at=time.time(),
            )
            for m in raw.get("messages", [])
        ]
        return Request(raw["n"], raw.get("pid", 0), raw.get("at", 0) / 1000,
                       raw.get("tools", []), messages, raw)

    def next_request(self, timeout: float, what: str) -> Request:
        """The next model call of this Pi, in order."""
        deadline = now() + timeout
        while True:
            request = self._load(self.seen + 1)
            if request is not None:
                self.seen += 1
                self.requests.append(request)
                self.inbox.extend(m for m in request.messages if m.role != "toolResult")
                self.world.trace("request", agent=self.channel, n=request.n, pid=request.pid,
                                 messages=[(m.role, m.tool, m.text[:1500]) for m in
                                           request.messages if m.role != "system"])
                self.pending = request
                return request
            if now() >= deadline:
                raise Violation(f"{self.channel}: no model call within {timeout:.0f}s ({what})")
            if self.stop_script.is_set():
                raise Violation(f"{self.channel}: script stopped while waiting for {what}")
            time.sleep(0.05)

    def reply(self, request: Request | None = None, **payload) -> None:
        request = request or self.pending
        if request is None:
            raise RuntimeError(f"{self.channel}: no pending model call to answer")
        path = self.dir / f"res-{request.n}.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload))
        tmp.rename(path)
        self.world.trace("reply", agent=self.channel, n=request.n, payload=payload)
        if self.pending is request:
            self.pending = None

    def session_file(self) -> Path | None:
        pid = self.requests[-1].pid if self.requests else 0
        data = self.world.ready().get(pid) if pid else None
        return Path(data["sessionFile"]) if data and data.get("sessionFile") else None

    def session_result(self, call_id: str) -> dict | None:
        """The tool result for call_id from this Pi's session file, if it was saved."""
        for entry in session_entries(self.session_file()):
            message = entry.get("message") or {}
            if message.get("role") == "toolResult" and message.get("toolCallId") == call_id:
                return message
        return None

    @property
    def pid(self) -> int:
        return (self.requests[-1].pid if self.requests else 0) or self.world.ready_pid(self.channel)

    # ---------------------------------------------------------------- high level
    def wait_turn(self, timeout: float = WAKE_DEADLINE, what: str = "a new turn") -> Request:
        if self.pending is not None:
            return self.pending
        if self.on_idle is not None:
            try:
                return self.next_request(1, what)
            except Violation:
                self.on_idle()
        return self.next_request(timeout, what)

    def start_call(self, tool: str, args: dict) -> "Call":
        request = self.wait_turn(DEADLINES["default"], f"a turn to call {tool}")
        self.reply(request, content=[tool_call(tool, args)])
        return Call(self, tool, args, f"e2e-{self.channel}-{request.n}-0", now())

    def call(self, tool: str, args: dict, deadline: float | None = None) -> Result:
        return self.start_call(tool, args).wait(deadline)

    def subagent(self, deadline: float | None = None, **args) -> Result:
        return self.call("subagent", args, deadline)

    def end_turn(self, text: str = "E2E turn done.") -> None:
        if self.pending is not None:
            self.reply(self.pending, text=text)

    def wait_wake(self, predicate: Callable[[Message], bool], what: str,
                  timeout: float = WAKE_DEADLINE, since: float = 0.0) -> Message:
        """Wait until a message to this Pi satisfies predicate. Ends idle turns meanwhile.

        since is a time.time() value. Messages seen before it don't count.
        """
        deadline = now() + timeout
        while True:
            for message in self.inbox:
                if message.at >= since and predicate(message):
                    return message
            self.end_turn()
            remaining = deadline - now()
            if remaining <= 0:
                raise Violation(f"{self.channel}: {what} did not arrive within {timeout:.0f}s")
            try:
                self.next_request(remaining, what)
            except Violation:
                raise Violation(f"{self.channel}: {what} did not arrive within {timeout:.0f}s")

    def saw(self, predicate: Callable[[Message], bool], since: float = 0.0) -> bool:
        return any(m.at >= since and predicate(m) for m in self.inbox)

    # ---------------------------------------------------------------- scripts
    def play(self, steps: list["Step"], then: str = "idle") -> "Agent":
        """Answer this Pi's model calls from steps in a background thread.

        After the last step every new turn ends at once (then="idle"), or the script stops
        answering (then="stop").
        """

        def body():
            try:
                for step in steps:
                    if self.stop_script.is_set():
                        return
                    step.run(self)
                self.steps_done.set()
                while then == "idle" and not self.stop_script.is_set():
                    if self.pending is not None:
                        self.end_turn()
                    try:
                        self.next_request(1, "idle turn")
                    except Violation:
                        continue
                    self.end_turn()
            except BaseException as error:  # noqa: BLE001 - reported by the scenario
                if not self.stop_script.is_set():
                    self.script_error = error
                    log(f"{self.channel}: script failed: {error}")

        self.thread = threading.Thread(target=body, name=f"script-{self.channel}", daemon=True)
        self.thread.start()
        return self

    def join(self, timeout: float = 120) -> None:
        """Wait until the script has played its last step."""
        deadline = now() + timeout
        while self.thread and not self.steps_done.is_set():
            if self.script_error:
                raise self.script_error
            if now() > deadline:
                raise Violation(f"{self.channel}: script did not finish within {timeout:.0f}s")
            time.sleep(0.05)
        if self.script_error:
            raise self.script_error

    def mark(self, name: str) -> None:
        self.marks[name] = time.time()

    def wait_mark(self, name: str, timeout: float = WAKE_DEADLINE) -> float:
        """Wait until the script reached the step that sets this mark."""
        wait_until(lambda: name in self.marks or self.script_error, timeout,
                   f"{self.channel} to reach {name}")
        self.check()
        return self.marks[name]

    def check(self) -> None:
        if self.script_error:
            raise self.script_error

    def stop(self) -> None:
        self.stop_script.set()


class Call:
    def __init__(self, agent: Agent, tool: str, args: dict, call_id: str, started: float):
        self.agent, self.tool, self.args, self.call_id, self.started = (
            agent, tool, args, call_id, started)
        self.result: Result | None = None

    @property
    def key(self) -> str:
        operation = self.args.get("operation") or self.args.get("action")
        if self.tool == "subagent":
            return f"subagent.{operation or 'launch'}"
        return self.tool

    def wait(self, deadline: float | None = None) -> Result:
        if self.result is not None:
            return self.result
        limit = deadline or DEADLINES.get(self.key, DEADLINES.get(self.tool, DEADLINES["default"]))
        agent = self.agent
        end = self.started + limit
        while True:
            remaining = end - now()
            if remaining <= 0:
                agent.world.liveness(self.key, now() - self.started, limit, ok=False)
                raise Violation(
                    f"{agent.channel}: {self.key} did not finish within {limit}s (hang)")
            try:
                request = agent.next_request(min(remaining, 2), f"result of {self.key}")
            except Violation:
                # A tool that ends the run (goal_wait, goal_complete, yield) is followed by
                # no model call. Its result is in the session file.
                saved = agent.session_result(self.call_id)
                if saved is None:
                    continue
                text = "\n".join(part.get("text", "") for part in saved.get("content") or []
                                 if isinstance(part, dict))
                message = Message("toolResult", text, self.tool, self.call_id,
                                  bool(saved.get("isError")), saved.get("details"), 0, time.time())
            else:
                message = request.result_for(self.call_id)
                if message is None:
                    # A new turn without our result means the call was dropped.
                    raise Violation(f"{agent.channel}: {self.key} produced no tool result")
            elapsed = now() - self.started
            self.result = Result(self.tool, self.args, message.is_error, message.text,
                                 message.details, elapsed)
            agent.results.append(self.result)
            agent.world.liveness(self.key, elapsed, limit, ok=elapsed <= limit)
            agent.world.trace("result", agent=agent.channel, key=self.key,
                              error=self.result.is_error, elapsed=round(elapsed, 2),
                              text=message.text[:2000])
            if elapsed > limit:
                raise Violation(f"{agent.channel}: {self.key} returned after its {limit}s deadline")
            if self.result.is_error and not self.result.text.strip():
                raise Violation(f"{agent.channel}: {self.key} was refused without a reason")
            return self.result


# ------------------------------------------------------------------ script steps
class Step:
    def run(self, agent: Agent) -> None:
        raise NotImplementedError


@dataclass
class Tool(Step):
    name: str
    args: dict
    check: Callable[[Result], Any] | None = None
    deadline: float | None = None
    mark: str | None = None

    def run(self, agent: Agent) -> None:
        if self.mark:
            agent.mark(self.mark + ".start")
        result = agent.call(self.name, self.args, self.deadline)
        if self.mark:
            agent.mark(self.mark)
        if self.check is not None and not self.check(result):
            raise Violation(f"{agent.channel}: unexpected {self.name} result {result!r}")


def Outcome(state: str = "delivered", summary: str = "E2E worker finished.",
            mark: str | None = None, **extra) -> Tool:
    args = {
        "version": 1,
        "state": state,
        "summary": summary,
        "acceptance": [{"criterion": "1", "status": "passed", "evidence": "scripted"}]
        if state == "delivered" else [{"criterion": "1", "status": "not_run"}],
        "artifacts": [],
        "remaining": [] if state == "delivered" else ["Scripted remaining work"],
    }
    if state != "delivered":
        args["next_action"] = "Continue when asked"
    args.update(extra)
    return Tool("task_outcome", args, check=lambda r: r.ok, mark=mark)


@dataclass
class Text(Step):
    text: str = "E2E turn done."
    usage: dict | None = None

    def run(self, agent: Agent) -> None:
        agent.wait_turn(DEADLINES["default"], "a turn to end")
        if self.usage:
            agent.reply(agent.pending, text=self.text, usage=self.usage)
        else:
            agent.end_turn(self.text)


@dataclass
class ProviderError(Step):
    message: str = "Codex error: Request blocked."
    mark: str = "error"

    def run(self, agent: Agent) -> None:
        agent.wait_turn(DEADLINES["default"], "a turn to fail")
        agent.reply(agent.pending, error=self.message)
        agent.mark(self.mark)


@dataclass
class Hang(Step):
    """The model never answers this call. Only an abort ends it."""

    mark: str = "hang"

    def run(self, agent: Agent) -> None:
        agent.wait_turn(DEADLINES["default"], "a turn to hang")
        agent.reply(agent.pending, hang=True)
        agent.mark(self.mark)


@dataclass
class Hold(Step):
    """Keep the current model call open until the event is set, then continue."""

    event: threading.Event
    mark: str = "hold"
    timeout: float = 600

    def run(self, agent: Agent) -> None:
        agent.wait_turn(DEADLINES["default"], "a turn to hold")
        agent.mark(self.mark)
        deadline = now() + self.timeout
        while not self.event.is_set() and not agent.stop_script.is_set():
            if now() > deadline:
                raise Violation(f"{agent.channel}: hold was never released")
            time.sleep(0.05)


@dataclass
class Await(Step):
    """Wait for a later turn whose messages satisfy predicate, ending other turns."""

    predicate: Callable[[Message], bool]
    what: str
    timeout: float = WAKE_DEADLINE
    mark: str | None = None

    def run(self, agent: Agent) -> None:
        agent.wait_wake(self.predicate, self.what, self.timeout)
        if self.mark:
            agent.mark(self.mark)


@dataclass
class Do(Step):
    action: Callable[[Agent], Any]

    def run(self, agent: Agent) -> None:
        self.action(agent)


# ------------------------------------------------------------------ the world
class World:
    """One scenario: a fresh tmux server under systemd user, a parent Pi and its workers."""

    def __init__(self, name: str):
        self.name = name
        # Unix socket paths are short. Keep the state root short.
        self.root = HOME / "e" / hashlib.sha1(name.encode()).hexdigest()[:6]
        self.channels = self.root / "channels"
        self.out = RESULTS / name
        self.agents: dict[str, Agent] = {}
        self.parent_pane: str | None = None
        self.ops: list[dict] = []
        self.violations: list[str] = []
        self.started = now()
        self._trace = None
        self.background: list[subprocess.Popen] = []

    # ---------------------------------------------------------------- setup
    @property
    def env(self) -> dict[str, str]:
        state = self.root / "s"
        return {
            "PATH": f"{self.root / 'shims'}:{CFG['path']}",
            "HOME": str(HOME),
            "USER": "alice",
            "LOGNAME": "alice",
            "LANG": "C.UTF-8",
            "TERM": "xterm-256color",
            "XDG_RUNTIME_DIR": "/run/user/1000",
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
            "XDG_STATE_HOME": str(state / "x"),
            # Pi's compiled-extension cache survives between scenarios, as on a user's machine.
            "XDG_CACHE_HOME": str(HOME / ".cache-e2e"),
            "XDG_DATA_HOME": str(state / "data"),
            "PI_CODING_AGENT_DIR": str(AGENT_DIR),
            "PI_CODING_AGENT_SESSION_DIR": str(state / "sessions"),
            "PI_TUI_WORKER_LAUNCHER": CFG["pi"],
            "PI_TUI_WORKER_LAUNCH_MODE": "none",
            "PI_E2E_CHANNEL_ROOT": str(self.channels),
            "PI_SKIP_VERSION_CHECK": "1",
        }

    def setup(self) -> None:
        reset_user_state()
        for path in (self.root, self.out):
            shutil.rmtree(path, ignore_errors=True)
            path.mkdir(parents=True)
        (self.root / "shims").mkdir()
        # Native managers cache resolved executable paths. Install pass-through wrappers before
        # starting Pi, then change their fault scripts without changing the resolved paths.
        for tool in ("git", "tmux"):
            self.install_tool_shim(tool)
        self.channels.mkdir()
        self._trace = open(self.out / "trace.jsonl", "a")
        threading.Thread(target=self._sample_load, daemon=True).start()
        shutil.rmtree(WORK, ignore_errors=True)
        WORK.mkdir()
        git = ["git", "-C", str(WORK), "-c", "user.name=E2E", "-c",
               "user.email=e2e@example.invalid"]
        run(git + ["init", "-q", "-b", "main"])
        (WORK / "README.md").write_text("e2e workspace\n")
        run(git + ["add", "README.md"])
        run(git + ["commit", "-q", "-m", "init"])
        env_args = [f"--setenv={k}={v}" for k, v in self.env.items()]
        run(["systemd-run", "--user", "--unit", "pae-e2e-tmux", "--collect",
             "--property=Type=forking", "--property=KillMode=control-group", *env_args,
             "--working-directory", str(WORK), "tmux", "new-session", "-d", "-s", "e2e",
             "-x", "200", "-y", "50"])
        wait_until(lambda: self.tmux("list-sessions", check=False), 20, "the tmux server")

    def teardown(self) -> None:
        for agent in self.agents.values():
            agent.stop()
        for pane in self.tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_pid} #{window_name}",
                              check=False).splitlines():
            pane_id = pane.split()[0]
            text = self.tmux("capture-pane", "-p", "-S", "-200", "-t", pane_id, check=False)
            (self.out / f"pane-{pane_id.strip('%')}.txt").write_text(pane + "\n" + text)
        for process in self.background:
            process.kill()
        (self.out / "units.txt").write_text(
            run("systemctl --user list-units --all --no-pager 'pi-job-*' 'pae-e2e-*'; "
                "journalctl --user --no-pager -n 300", check=False))
        if getattr(self, "deployed", False):
            try:
                self.deploy("booted")
            except Exception as error:  # noqa: BLE001 - the next scenario reports it
                log(f"could not undo the deploy: {error}")
        for log_file in self.root.glob("*.log"):
            shutil.copy(log_file, self.out / log_file.name)
        shutil.copytree(self.channels, self.out / "channels", dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("*.tmp"))
        if self._trace:
            self._trace.close()
        reset_user_state()

    def tmux(self, *args: str, check: bool = True) -> str:
        # The driver's own tmux calls skip the fault shims.
        result = subprocess.run(["tmux", *args], capture_output=True, text=True, timeout=10,
                                env={**os.environ, **self.env, "PATH": CFG["path"]})
        if check and result.returncode != 0:
            raise RuntimeError(f"tmux {args!r}: {result.stderr.strip()}")
        return result.stdout.strip()

    def _sample_load(self) -> None:
        while self._trace and not self._trace.closed:
            try:
                self.trace("load", avg=Path("/proc/loadavg").read_text().split()[:3])
            except (OSError, ValueError):
                return
            time.sleep(5)

    def trace(self, kind: str, **fields) -> None:
        if self._trace:
            self._trace.write(json.dumps({"t": round(now() - self.started, 3), "kind": kind,
                                          **fields}, default=str) + "\n")
            self._trace.flush()

    def liveness(self, key: str, elapsed: float, deadline: float, ok: bool) -> None:
        self.ops.append({"op": key, "elapsed": round(elapsed, 2), "deadline": deadline, "ok": ok})
        if not ok:
            self.violations.append(f"{key} exceeded {deadline}s")

    # ---------------------------------------------------------------- Pi processes
    def agent(self, channel: str) -> Agent:
        if channel not in self.agents:
            self.agents[channel] = Agent(self, channel)
        return self.agents[channel]

    def ready(self) -> dict[int, dict]:
        ready = {}
        for path in (self.channels / "ready").glob("*.json"):
            data = read_json(path)
            if data:
                ready[data["pid"]] = data
        return ready

    def ready_pid(self, channel: str) -> int:
        agent = self.agents.get(channel)
        return agent.requests[-1].pid if agent and agent.requests else 0

    def start_parent(self, channel: str = "parent", session: str | None = None,
                     prompt: str | None = None, timeout: float = 90) -> Agent:
        """Start the root Pi in a tmux window and give it its first prompt."""
        session_file = session or str(self.root / "parent-session.jsonl")
        command = f"exec pi --session {shlex.quote(session_file)}"
        before = now()
        pane = self.tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "e2e:", "-n",
                         channel, "-c", str(WORK), command)
        self.tmux("set-option", "-p", "-t", pane, "remain-on-exit", "on")
        self.parent_pane = pane
        pid = int(self.tmux("display-message", "-p", "-t", pane, "#{pane_pid}"))
        wait_until(lambda: (r := self.ready().get(pid)) and r["at"] / 1000 > time.time() - 600,
                   timeout, f"{channel} Pi to start")
        self.parent_pid = pid
        agent = self.agent(channel)
        agent.stop_script.clear()
        agent.on_idle = lambda: self.type(pane, f"E2E_DRIVE:{channel} User prompt, carry on.")
        self.type(pane, prompt or f"E2E_DRIVE:{channel} You are the scripted parent.")
        agent.next_request(timeout, "the first parent turn")
        log(f"{channel}: started pid {pid} in {now() - before:.1f}s")
        return agent

    def type(self, pane: str, text: str, enters: int = 1) -> None:
        """Type into a Pi pane like a person. A slash command with an argument needs a second
        Enter, the first one accepts the completion menu."""
        self.tmux("send-keys", "-t", pane, "-l", text)
        for _ in range(enters):
            time.sleep(0.4)
            self.tmux("send-keys", "-t", pane, "Enter")

    def screen(self, pane: str) -> str:
        return self.tmux("capture-pane", "-p", "-t", pane, check=False)

    def stop_parent(self, hard: bool = True) -> None:
        """Kill the root Pi like a crash (hard) or quit it."""
        pid = self.parent_pid
        if hard:
            os.kill(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGTERM)
        wait_until(lambda: not pid_alive(pid), 30, "the parent Pi to exit")
        if self.parent_pane:
            self.tmux("kill-pane", "-t", self.parent_pane, check=False)
        parent = self.agents.get("parent")
        if parent:
            parent.pending = None

    def restart_parent(self, hard: bool = True) -> Agent:
        self.stop_parent(hard)
        return self.start_parent(prompt="E2E_DRIVE:parent The parent was restarted.")

    def reload_pane(self, pane: str) -> None:
        self.type(pane, "/reload")

    def worker_pids(self) -> list[int]:
        return [pid for pid, data in self.ready().items() if data.get("subagentId")
                and pid_alive(pid)]

    def pi_processes(self) -> list[int]:
        out = run(["pgrep", "-u", "alice", "-f", r"\.pi-wrapped"], check=False)
        return [int(pid) for pid in out.split()]

    # ---------------------------------------------------------------- faults
    def set_tool_fault(self, tool: str, content: str) -> None:
        path = self.root / f"{tool}.fault.sh"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(content)
        temporary.rename(path)

    def install_tool_shim(self, tool: str) -> None:
        real = shutil.which(tool, path=CFG["path"])
        if real is None:
            raise RuntimeError(f"missing runtime tool {tool}")
        self.set_tool_fault(tool, "")
        shim = self.root / "shims" / tool
        fault = shlex.quote(str(self.root / f"{tool}.fault.sh"))
        shim.write_text(f'#!/bin/sh\n. {fault}\nexec {shlex.quote(real)} "$@"\n')
        shim.chmod(0o755)

    def slow_tool(self, tool: str, seconds: float, only: str | None = None,
                  unkillable: bool = False) -> None:
        """Calls of a command-line tool (git, tmux) wait first: all of them, or those whose
        arguments contain the word `only`. unkillable ignores SIGTERM, like a command stuck on a
        hung filesystem. Every call is logged to <tool>.log. Undo with seconds=0."""
        if seconds <= 0:
            self.set_tool_fault(tool, "")
            return
        real = shutil.which(tool, path=CFG["path"])
        log_file = self.root / f"{tool}.log"
        match = (f'case " $* " in *{shlex.quote(" " + only + " ")}*) ;; *) exec {real} "$@";; '
                 "esac\n") if only else ""
        trap = "trap '' TERM INT HUP\n" if unkillable else ""
        self.set_tool_fault(tool, f"echo \"$(date +%s.%N) $*\" >> {log_file}\n{match}{trap}"
                                  f"sleep {seconds}\n")

    def slow_git(self, seconds: float, only: str | None = None, unkillable: bool = False) -> None:
        self.slow_tool("git", seconds, only, unkillable)

    def tool_calls(self, tool: str) -> list[str]:
        try:
            return (self.root / f"{tool}.log").read_text().splitlines()
        except FileNotFoundError:
            return []

    def git_calls(self) -> list[str]:
        return self.tool_calls("git")

    def load(self, workers: int = 8, seconds: int = 120) -> None:
        """Saturate the CPUs."""
        self.background.append(subprocess.Popen(
            ["stress-ng", "--cpu", str(workers), "--timeout", f"{seconds}s", "--quiet"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))

    def stop_load(self) -> None:
        for process in self.background:
            process.kill()
        self.background.clear()

    def soft(self, message: str) -> None:
        """Record a failed rule and keep going, so the rest of the scenario still runs."""
        log(f"VIOLATION {message}")
        self.trace("violation", message=message)
        self.violations.append(message)

    def parent_session_has(self, text: str) -> bool:
        return any(text in json.dumps(entry) for entry in
                   session_entries(self.root / "parent-session.jsonl"))

    def deploy(self, which: str = "deploy") -> None:
        """Switch the system, and with it Home Manager's Pi files, like a real deploy."""
        target = ("/run/booted-system" if which == "booted"
                  else f"/run/booted-system/specialisation/{which}")
        run(["sudo", f"{target}/bin/switch-to-configuration", "test"], timeout=300)
        self.deployed = which != "booted"

    def ready_at(self, pid: int) -> float:
        data = self.ready().get(pid)
        return data["at"] / 1000 if data else 0.0

    def wait_reload(self, pid: int, since: float, timeout: float, what: str,
                    idle: "Agent | None" = None) -> None:
        """Wait for a reload of this Pi. Turns of `idle` end at once, so it stays idle."""

        def reloaded():
            if idle is not None:
                idle.end_turn()
                if idle._load(idle.seen + 1):
                    idle.next_request(1, "a turn while waiting for a reload")
                    idle.end_turn()
            return self.ready_at(pid) > since

        wait_until(reloaded, timeout, what, every=0.5)

    def check_violations(self) -> None:
        for agent in self.agents.values():
            agent.check()
        if self.violations:
            raise Violation("; ".join(self.violations))


def session_entries(path: Path | None) -> list[dict]:
    if path is None:
        return []
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return []
    entries = []
    for line in lines:
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return entries


def pid_alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except (FileNotFoundError, ProcessLookupError, IndexError):
        return False
    return state != "Z"


def environ(pid: int) -> dict[str, str]:
    try:
        raw = Path(f"/proc/{pid}/environ").read_bytes()
    except OSError:
        return {}
    items = raw.decode(errors="replace").split("\0")
    return dict(item.split("=", 1) for item in items if "=" in item)


class SocketHijack:
    """Put a proxy in front of a worker's control socket while the worker stays alive.

    silent:  accept connections and never answer.
    slow:    forward every request after a delay.
    status:  delay only status requests, like a busy worker snapshot.
    capabilities: delay only cleanup capability discovery.
    receipt: forward requests, except prompts, which get a "queued" transport receipt and a
             dropped connection without reaching the worker. That is the lost-reply case of #899.
    drop:    forward everything, but close a prompt's connection right after the worker's
             transport receipt, so the worker has the prompt and the parent loses the reply.
    """

    def __init__(self, path: str, mode: str = "silent", delay: float = 30):
        self.path, self.mode, self.delay = path, mode, delay
        self.dropped: list[dict] = []
        self.delayed: list[dict] = []
        self.accepted = 0
        self.moved = path + ".e2e-orig"
        self.server: socket.socket | None = None
        self.stopped = threading.Event()

    def __enter__(self) -> "SocketHijack":
        os.rename(self.path, self.moved)
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(self.path)
        os.chmod(self.path, 0o600)
        self.server.listen(64)
        self.server.settimeout(0.2)
        threading.Thread(target=self._serve, daemon=True).start()
        return self

    def _serve(self) -> None:
        held = []
        while not self.stopped.is_set():
            try:
                client, _ = self.server.accept()
            except (socket.timeout, OSError):
                continue
            self.accepted += 1
            if self.mode == "silent":
                held.append(client)
            elif self.mode in {"receipt", "drop", "status", "capabilities"}:
                threading.Thread(target=self._receipt, args=(client,), daemon=True).start()
            else:
                threading.Thread(target=self._proxy, args=(client,), daemon=True).start()
        for client in held:
            client.close()

    def _receipt(self, client: socket.socket) -> None:
        data = b""
        client.settimeout(10)
        try:
            while b"\n" not in data:
                chunk = client.recv(65536)
                if not chunk:
                    client.close()
                    return
                data += chunk
        except OSError:
            client.close()
            return
        line = data.split(b"\n", 1)[0]
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            request = {}
        if self.mode in {"status", "capabilities"}:
            matches = request.get("operation") == self.mode
            if matches:
                self.delayed.append(request)
            self._proxy(client, first=data, delay=self.delay if matches else 0)
            return
        if request.get("operation") != "prompt":
            self._proxy(client, first=data, delay=0)
            return
        if self.mode == "drop":
            self.dropped.append(request)
            upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                upstream.connect(self.moved)
                upstream.sendall(data)
                upstream.settimeout(15)
                reply = b""
                while b"\n" not in reply:
                    chunk = upstream.recv(65536)
                    if not chunk:
                        break
                    reply += chunk
                client.sendall(reply.split(b"\n", 1)[0] + b"\n")
            except OSError:
                pass
            finally:
                client.close()
                time.sleep(0.5)
                upstream.close()
            return
        state = read_json(Path(self.path).parent / "state.json") or {}
        receipt = {"protocol": 1, "requestId": request.get("requestId"),
                   "workerEpoch": request.get("workerEpoch"), "ok": True,
                   "sequence": int(state.get("sequence") or 0), "receipt": "queued"}
        self.dropped.append(request)
        try:
            client.sendall(json.dumps(receipt).encode() + b"\n")
        finally:
            client.close()

    def _proxy(self, client: socket.socket, first: bytes = b"", delay: float | None = None) -> None:
        time.sleep(self.delay if delay is None else delay)
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            upstream.connect(self.moved)
            if first:
                upstream.sendall(first)
        except OSError:
            client.close()
            return
        client.settimeout(None)

        def pump(a, b):
            try:
                while data := a.recv(65536):
                    b.sendall(data)
            except OSError:
                pass
            finally:
                for s in (a, b):
                    try:
                        s.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass

        threading.Thread(target=pump, args=(client, upstream), daemon=True).start()
        pump(upstream, client)

    def __exit__(self, *exc) -> None:
        self.stopped.set()
        if self.server:
            self.server.close()
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        os.rename(self.moved, self.path)


def reset_user_state() -> None:
    """Stop every Pi, job and tmux server of the test user and remove their state."""
    run("systemctl --user stop 'pi-job-*' 'pae-e2e-*' 2>/dev/null; "
        "systemctl --user reset-failed 2>/dev/null; true", check=False)
    run(["tmux", "kill-server"], check=False)
    run(["pkill", "-KILL", "-u", "alice", "-f", r"\.pi-wrapped"], check=False)
    run(["pkill", "-KILL", "-u", "alice", "stress-ng"], check=False)
    wait_until(lambda: not run(["pgrep", "-u", "alice", "-f", r"\.pi-wrapped"],
                               check=False).strip(), 20, "old Pi processes to exit")
    # Keep the Home Manager links. Remove everything Pi wrote into its agent directory.
    for path in sorted(AGENT_DIR.rglob("*"), key=lambda p: len(p.parts), reverse=True):
        if path.is_symlink():
            continue
        if path.is_dir():
            if not any(path.iterdir()):
                path.rmdir()
        else:
            path.unlink()
    for path in (HOME / ".local" / "state", HOME / ".cache",
                 HOME / ".local" / "share" / "pi-goals"):
        shutil.rmtree(path, ignore_errors=True)
    for path in Path("/tmp").glob("pi-*"):
        if path.owner() == "alice":
            shutil.rmtree(path, ignore_errors=True) if path.is_dir() else path.unlink()


# ------------------------------------------------------------------ subagent helpers
@dataclass
class Worker:
    """A launched child as the parent sees it."""

    channel: str
    job_id: str
    child_id: str
    task_id: str
    launch: Result


def task_text(channel: str, text: str = "Scripted worker.") -> str:
    return f"E2E_DRIVE:{channel} {text}"


def children(result: Result) -> list[dict]:
    details = result.details or {}
    groups = details.get("groups") or ([details["group"]] if details.get("group") else [])
    return [child for group in groups for child in group.get("children", [])]


def launch(parent: Agent, channel: str, background: bool = True, text: str = "Scripted worker.",
           **extra) -> Worker:
    args = {"task": task_text(channel, text), "acceptance": ["Finish the scripted steps"],
            "background": background, **extra}
    result = parent.subagent(**args)
    if result.is_error:
        raise Violation(f"launch of {channel} failed: {result.text[:500]}")
    child = children(result)[0]
    return Worker(channel, result.find("job_id"), child["child_id"], child["task_id"], result)


def launch_many(parent: Agent, channels: list[str], mode: str = "tasks", **extra) -> list[Worker]:
    specs = [{"task": task_text(c), "acceptance": ["Finish the scripted steps"]} for c in channels]
    result = parent.subagent(**{mode: specs, "background": True, **extra})
    if result.is_error:
        raise Violation(f"{mode} launch failed: {result.text[:500]}")
    job = result.find("job_id")
    found = children(result)
    return [Worker(c, job, found[i]["child_id"], found[i]["task_id"], result)
            for i, c in enumerate(channels)]


def child_of(result: Result, child_id: str) -> dict | None:
    return next((c for c in children(result) if c.get("child_id") == child_id), None)


def status(parent: Agent, worker: Worker) -> str | None:
    result = parent.subagent(operation="status", job_id=worker.job_id)
    if result.is_error:
        return None
    child = child_of(result, worker.child_id)
    return child.get("status") if child else None


def wait_status(parent: Agent, worker: Worker, accept: set[str], timeout: float = 90,
                every: float = 2) -> str:
    """Poll subagent status until the child is in one of the accepted states."""
    deadline = now() + timeout
    seen = None
    while now() < deadline:
        seen = status(parent, worker)
        if seen in accept:
            return seen
        time.sleep(every)
    raise Violation(f"{worker.channel} stayed {seen!r}, expected one of {sorted(accept)}")


def subagent_notice(job_id: str, child_id: str | None = None, terminal: bool = True):
    """Match a message that carries a terminal notice for this subagent job (or child)."""

    def match(message: Message) -> bool:
        return message.role == "user" and any(
            item.get("kind") == "subagent" and item.get("job_id") == job_id
            and (child_id is None or item.get("child_id") == child_id)
            and (not terminal or item.get("completion") is True)
            for item in message.notices)

    return match


def job_notice(job_id: str):
    def match(message: Message) -> bool:
        return message.role == "user" and any(
            item.get("kind") == "job" and item.get("id") == job_id
            and item.get("completion") is True for item in message.notices)

    return match


def completion_wake(parent: Agent, job_id: str, what: str = "completion",
                    timeout: float = WAKE_DEADLINE, since: float = 0.0,
                    child_id: str | None = None) -> Message:
    """A terminal notice for this subagent job must wake the parent in time."""
    return parent.wait_wake(subagent_notice(job_id, child_id), f"{what} wake for {job_id}",
                            timeout, since)


def notice_items(message: Message, kind: str) -> list[dict]:
    return [item for item in message.notices if item.get("kind") == kind]


def wait_gone(pid: int, timeout: float, what: str) -> None:
    wait_until(lambda: not pid_alive(pid), timeout, what)


def worker_pid(world: World, worker: Worker, timeout: float = 60) -> int:
    agent = world.agent(worker.channel)
    wait_until(lambda: agent.requests or agent._load(agent.seen + 1), timeout,
               f"{worker.channel} to make its first model call")
    if agent.requests:
        return agent.requests[0].pid
    return agent._load(agent.seen + 1).pid


def job_gate(world: World, name: str) -> tuple[str, Path]:
    """A shell command that runs until the gate file appears, and the gate path."""
    gate = world.root / "gates" / name
    gate.parent.mkdir(exist_ok=True)
    return (f"echo job-{name}-started; while [ ! -e {shlex.quote(str(gate))} ]; do sleep 0.2; "
            f"done; echo job-{name}-done", gate)


# ------------------------------------------------------------------ Goals helpers
def goal_call(parent: Agent, deadline: float | None = None, **args) -> Result:
    return parent.call("goal_manage", {"scope": "saved", **args}, deadline)


def saved_goal(result: Result) -> dict:
    goal = result.get("savedGoals", "goal") or result.find("goal")
    return goal if isinstance(goal, dict) else {}


def goal_status(parent: Agent, goal_id: str) -> dict:
    result = goal_call(parent, action="status", goal_id=goal_id)
    if result.is_error:
        raise Violation(f"goal status failed: {result.text[:300]}")
    return saved_goal(result)


def wait_goal(parent: Agent, goal_id: str, accept: Callable[[dict], bool], what: str,
              timeout: float = 90) -> dict:
    deadline = now() + timeout
    goal = {}
    while now() < deadline:
        goal = goal_status(parent, goal_id)
        if accept(goal):
            return goal
        time.sleep(2)
    raise Violation(f"Goal {goal_id} never became {what}. Last state {json.dumps(goal)[:600]}")


def goal_wait_step(reason: str = "Waiting for the parent.") -> "Do":
    """A coordinator turn that writes a reply and calls goal_wait alone."""

    def body(agent: Agent) -> None:
        request = agent.wait_turn(DEADLINES["default"], "a coordinator turn")
        agent.reply(request, content=[{"type": "text", "text": reason},
                                      tool_call("goal_wait", {"reason": reason})])
        call = Call(agent, "goal_wait", {"reason": reason}, f"e2e-{agent.channel}-{request.n}-1",
                    now())
        result = call.wait(DEADLINES["goal_manage"])
        if result.is_error:
            raise Violation(f"{agent.channel}: goal_wait failed: {result.text[:300]}")

    return Do(body)


def runtime_of(parent: Agent, worker: Worker) -> dict:
    """The worker's runtime record (control socket, pane, pid) from subagent status."""
    deadline = now() + 60
    while now() < deadline:
        result = parent.subagent(operation="status", job_id=worker.job_id)
        child = child_of(result, worker.child_id) or {}
        if child.get("runtime", {}).get("controlSocket"):
            return child["runtime"]
        time.sleep(1)
    raise Violation(f"{worker.channel}: status never reported a control socket")
