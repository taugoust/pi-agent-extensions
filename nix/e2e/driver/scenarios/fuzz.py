"""Model-based fuzzing: seeded random operations and faults, checked against the Quint system
model (spec/system/system.qnt) while they run on the real system.

Each seed picks operations the model allows (launch, end a turn, start, finish and read jobs,
cancel, resume, prompt, reap, crash), runs them through the real tools and applies them to the
model. Harness moves the model expects (start, deliver, stop a job, wake the owner of a finished
job) must show up in the real system within a deadline. Real moves the model doesn't allow fail
the seed. Faults (SIGSTOP, a slow control socket, CPU load) run between operations and must not
make any tool call hang. A failing seed replays with `--seed N`.
"""

from __future__ import annotations

import json
import os
import random
import signal
import time

from e2e import (CFG, WAKE_DEADLINE, Outcome, SocketHijack, Violation, World, child_of, children,
                 job_gate, job_notice, launch, log, now, pid_alive, subagent_notice, tool_call)
from quint_oracle import Oracle

WORKERS = ["w1", "w2", "w3"]
JOBS = ["j1", "j2"]
ROOT = "root"
ISSUE = "#920 #931 #934"

# Observed child status -> model phases it may stand for.
PHASES = {
    "Launching": {"pending", "launching", "running"},
    "Running": {"running", "launching"},
    "Waiting": {"running", "waiting"},
    "Cancelled": {"cancelled"},
    "Lost": {"failed", "exited", "lost", "crashed", "dead", "cancelled"},
}
FINISHED = {"Completed": {"completed"}, "Failed": {"failed"}}


class Seed:
    def __init__(self, world: World, seed: int, steps: int):
        self.world, self.seed, self.steps = world, seed, steps
        self.rng = random.Random(seed)
        self.model = Oracle(CFG["quint"], CFG["spec"])
        self.workers: dict[str, object] = {}
        self.jobs: dict[str, dict] = {}
        self.trace: list[dict] = []
        self.parent = world.start_parent(prompt="E2E_DRIVE:parent Fuzz parent.")

    # ---------------------------------------------------------------- model
    def q(self, expression: str) -> bool:
        return self.model.holds(expression)

    def phase(self, c: str) -> str:
        return self.model.value(f'was(s, "{c}")')

    def outcome(self, c: str) -> str:
        return self.model.value(f'wk(s, "{c}").outcome')

    def move(self, action: str, why: str) -> None:
        """A move the real system made. The model must allow it."""
        if not self.model.act(action):
            raise Violation(f"seed {self.seed}: the real system did {action} ({why}), which the "
                            f"model does not allow")
        self.trace.append({"model": action, "why": why})
        self.sync_paseo()

    def sync_paseo(self) -> None:
        # No Paseo runs here. Its pill moves are applied so they never block a harness move.
        for c in WORKERS:
            self.model.act(f'paseoSync("{c}")')

    def enabled(self) -> list[tuple]:
        # These guards are pure and the model does not move while choosing an operation.
        # One REPL evaluation keeps the same choices without dozens of parser round trips.
        guards = []
        for c in WORKERS:
            guards.extend(guard.replace("@", f'"{c}"') for guard in [
                "canLaunch(s, ROOT, @, false)", "canEndTurn(s, @)", "canCancel(s, ROOT, @)",
                "canResume(s, ROOT, @)", "canPrompt(s, ROOT, @)", "canParentReap(s, ROOT, @)",
                "canCrash(s, @)", *[f'canStartJob(s, @, "{j}")' for j in JOBS],
            ])
        for j in JOBS:
            guards.extend([f'canStartJob(s, ROOT, "{j}")', f'canJobExit(s, "{j}")',
                           f'canReadJob(s, "{j}")'])
        enabled = dict(zip(guards, self.model.holds_many(guards)))
        ops = []
        for c in WORKERS:
            q = lambda guard: enabled[guard.replace("@", f'"{c}"')]  # noqa: E731
            if q("canLaunch(s, ROOT, @, false)") and len(self.workers) < 3:
                ops.append(("launch", c))
            if q("canEndTurn(s, @)"):
                ops += [("end", c, "Completed"), ("end", c, "Completed"), ("end", c, "Failed")]
            if q("canCancel(s, ROOT, @)") and self.pid(c):
                ops.append(("cancel", c))
            if q("canResume(s, ROOT, @)"):
                ops.append(("resume", c))
            if q("canPrompt(s, ROOT, @)"):
                ops.append(("prompt", c))
            if q("canParentReap(s, ROOT, @)"):
                ops.append(("reap", c))
            if q("canCrash(s, @)") and self.phase(c) in {"Running", "Waiting"} and self.pid(c):
                ops.append(("crash", c))
            for j in JOBS:
                if q(f'canStartJob(s, @, "{j}")'):
                    ops.append(("job", c, j))
        for j in JOBS:
            if enabled[f'canStartJob(s, ROOT, "{j}")']:
                ops.append(("job", ROOT, j))
            if enabled[f'canJobExit(s, "{j}")']:
                ops += [("exit", j), ("exit", j)]
            if enabled[f'canReadJob(s, "{j}")']:
                ops.append(("read", j))
        return ops

    # ---------------------------------------------------------------- real system
    def agent(self, c: str):
        return self.world.agent(c)

    def pid(self, c: str) -> int:
        agent = self.agent(c)
        pid = agent.requests[-1].pid if agent.requests else 0
        return pid if pid and pid_alive(pid) else 0

    def observe(self) -> dict[str, dict]:
        result = self.parent.subagent(operation="list", limit=50)
        if result.is_error:
            raise Violation(f"list failed: {result.text[:300]}")
        seen = {}
        for c, worker in self.workers.items():
            child = child_of(result, worker.child_id)
            seen[c] = child or {"status": "missing"}
        return seen

    def poll_worker_turns(self) -> None:
        """New turns of workers the fuzzer did not ask for."""
        for c in self.workers:
            agent = self.agent(c)
            if agent.pending is not None:
                continue
            if agent._load(agent.seen + 1) is None:
                continue
            request = agent.next_request(1, "a worker turn")
            phase = self.phase(c)
            if phase == "Running":
                continue
            if phase == "Launching":
                self.move(f'start("{c}")', "the worker started its first turn")
                continue
            raise Violation(f"seed {self.seed}: {c} started a turn while the model says it is "
                            f"{phase}: {[m.text[:120] for m in request.messages]}")

    def parent_notices(self) -> None:
        """Terminal notices that reached the parent, applied as deliver moves."""
        for c, worker in list(self.workers.items()):
            matched = [m for m in self.parent.inbox if subagent_notice(worker.job_id,
                                                                       worker.child_id)(m)]
            if not matched or getattr(worker, "delivered_seen", 0) >= len(matched):
                continue
            fresh = matched[getattr(worker, "delivered_seen", 0):]
            worker.delivered_seen = len(matched)
            states = {n.get("state") for m in fresh for n in m.notices
                      if n.get("kind") == "subagent" and n.get("child_id") == worker.child_id}
            if states == {"waiting"}:
                # A progress notice for a worker that delivered its outcome and waits for its
                # jobs. The model has no move for it, but the worker must be waiting.
                if self.phase(c) != "Waiting":
                    raise Violation(f"seed {self.seed}: the parent got a waiting notice for {c}, "
                                    f"which the model says is {self.phase(c)}")
                continue
            if self.q(f'canDeliver(s, "{c}")'):
                self.move(f'deliver("{c}")', "the parent got the terminal notice")
            elif self.phase(c) in {"Running", "Waiting", "Launching"}:
                notice = [n for n in matched[-1].notices if n.get("kind") == "subagent"]
                raise Violation(f"seed {self.seed}: the parent got a terminal notice for {c}, "
                                f"which the model says is {self.phase(c)}: "
                                f"{json.dumps(notice)[:400]}")

    def settle(self, timeout: float = WAKE_DEADLINE) -> dict:
        """Wait until the real system made every harness move the model expects."""
        deadline = now() + timeout
        while True:
            self.poll_worker_turns()
            # Queued notices reach the parent when its turn ends.
            self.parent.end_turn()
            try:
                self.parent.next_request(2, "a parent wake")
            except Violation:
                pass
            self.parent_notices()
            seen = self.observe()
            for j, record in self.jobs.items():
                if self.q(f'canStopJob(s, "{j}")') and record["unit_stopped"]():
                    self.move(f'stopJob("{j}")', "the job's unit stopped")
            for c, child in seen.items():
                if child.get("reaped") or child.get("status") == "missing":
                    if self.phase(c) != "Reaped":
                        self.move(f'autoReap("{c}")', "the worker was reaped on its own")
            expected = [(f"start {c}", f'canStart(s, "{c}")') for c in WORKERS]
            expected += [(f"deliver {c}", f'canDeliver(s, "{c}")') for c in self.workers]
            expected += [(f"stop {j}", f'canStopJob(s, "{j}")') for j in JOBS]
            enabled = self.model.holds_many([guard for _, guard in expected])
            waiting = [label for (label, _), allowed in zip(expected, enabled) if allowed]
            if not waiting:
                self.check_phases(seen)
                return seen
            if now() > deadline:
                observed = json.dumps({c: v.get("status") for c, v in seen.items()})
                raise Violation(f"seed {self.seed}: harness moves never happened: {waiting}. "
                                f"Observed {observed}")
            time.sleep(1)

    def check_phases(self, seen: dict) -> None:
        for c, child in seen.items():
            phase = self.phase(c)
            status = child.get("status")
            if phase == "Reaped":
                continue
            if phase == "Finished":
                allowed = FINISHED[self.outcome(c)]
            else:
                allowed = PHASES.get(phase, set())
            if status not in allowed:
                raise Violation(f"seed {self.seed}: {c} is {status!r} but the model says {phase}"
                                f"{'/' + self.outcome(c) if phase == 'Finished' else ''}")

    # ---------------------------------------------------------------- operations
    def run_op(self, op: tuple) -> None:
        kind, *rest = op
        log(f"seed {self.seed}: {op}")
        self.trace.append({"op": list(op)})
        if kind == "launch":
            c = rest[0]
            self.workers[c] = launch(self.parent, c, text=f"Fuzz worker {c}.")
            self.move(f'launch(ROOT, "{c}", false, false)', "subagent launch")
        elif kind == "end":
            c, outcome = rest
            agent = self.agent(c)
            if outcome == "Completed":
                agent.call("task_outcome", Outcome().args)
                agent.end_turn("Fuzz turn ends.")
            else:
                agent.reply(agent.pending, error="Codex error: Request blocked.")
            self.move(f'endTurn("{c}", {outcome})', "the worker ended its turn")
        elif kind == "job":
            owner, j = rest
            command, gate = job_gate(self.world, f"{self.seed}-{j}")
            caller = self.parent if owner == ROOT else self.agent(owner)
            result = caller.call("background_job", {"action": "start", "command": command,
                                                    "name": f"fuzz {j}"})
            if result.is_error:
                raise Violation(f"job start failed: {result.text[:300]}")
            job_id = result.find("job_id") or result.find("id")
            unit = f"pi-job-{job_id}.service"
            from e2e import run as sh
            self.jobs[j] = {"id": job_id, "gate": gate, "owner": owner, "unit_stopped": lambda: sh(
                ["systemctl", "--user", "show", "-p", "ActiveState", "--value", unit],
                check=False).strip() in {"inactive", "failed", ""}}
            self.move(f'startJob("{owner}", "{j}")', "background_job start")
        elif kind == "exit":
            j = rest[0]
            record = self.jobs[j]
            owner = record["owner"]
            waiting = owner != ROOT and self.phase(owner) == "Waiting"
            record["gate"].touch()
            self.move(f'jobExit("{j}")', "the job exited")
            if owner == ROOT:
                self.parent.wait_wake(job_notice(record["id"]), f"{j} completion wake")
                self.parent.wait_turn()
            elif waiting:
                agent = self.agent(owner)
                agent.wait_wake(job_notice(record["id"]), f"{j} wakes {owner}")
        elif kind == "read":
            j = rest[0]
            record = self.jobs[j]
            caller = self.parent if record["owner"] == ROOT else self.agent(record["owner"])
            result = caller.call("background_job", {"action": "output", "job_id": record["id"]})
            if result.is_error:
                raise Violation(f"job output failed: {result.text[:300]}")
            self.move(f'readJob("{j}")', "background_job output")
        elif kind == "cancel":
            c = rest[0]
            result = self.parent.subagent(operation="cancel", job_id=self.workers[c].job_id)
            if result.is_error:
                raise Violation(f"cancel failed: {result.text[:300]}")
            self.agent(c).pending = None
            self.move(f'cancel(ROOT, "{c}")', "subagent cancel")
        elif kind == "resume":
            c = rest[0]
            result = self.parent.subagent(operation="resume", task_id=self.workers[c].task_id,
                                          message="Fuzz resume.")
            if result.is_error:
                raise Violation(f"resume failed: {result.text[:300]}")
            self.retarget(c, result)
            self.move(f'resume(ROOT, "{c}")', "subagent resume")
        elif kind == "prompt":
            c = rest[0]
            result = self.parent.subagent(operation="prompt", child_id=self.workers[c].child_id,
                                          message="Fuzz prompt.", control_mode="follow_up")
            if result.is_error:
                raise Violation(f"prompt failed: {result.text[:300]}")
            self.retarget(c, result)
            self.move(f'prompt(ROOT, "{c}")', "subagent prompt")
            agent = self.agent(c)
            agent.wait_turn(WAKE_DEADLINE, "the prompted turn")
        elif kind == "reap":
            c = rest[0]
            result = self.parent.subagent(operation="reap", job_id=self.workers[c].job_id)
            if result.is_error:
                raise Violation(f"reap failed: {result.text[:300]}")
            self.move(f'parentReap(ROOT, "{c}")', "subagent reap")
        elif kind == "crash":
            c = rest[0]
            os.kill(self.pid(c), signal.SIGKILL)
            self.agent(c).pending = None
            self.move(f'crash("{c}")', "SIGKILL")

    def retarget(self, c: str, result) -> None:
        """A resume or prompt may start a new attempt with new IDs."""
        found = children(result)
        if found and found[0].get("child_id"):
            worker = self.workers[c]
            worker.child_id = found[0]["child_id"]
            worker.job_id = result.find("job_id") or worker.job_id
            # Notices already in the inbox for these IDs belong to earlier runs.
            worker.delivered_seen = len([m for m in self.parent.inbox if subagent_notice(
                worker.job_id, worker.child_id)(m)])

    def fault(self) -> None:
        live = [c for c in self.workers if self.pid(c)]
        kind = self.rng.choice(["sigstop", "socket", "load"])
        if kind == "load":
            log(f"seed {self.seed}: fault load")
            self.world.load(4, 20)
            return
        if not live:
            return
        c = self.rng.choice(live)
        log(f"seed {self.seed}: fault {kind} {c}")
        self.trace.append({"fault": kind, "worker": c})
        worker = self.workers[c]
        if kind == "sigstop":
            pid = self.pid(c)
            os.kill(pid, signal.SIGSTOP)
            try:
                self.parent.subagent(operation="list")
                self.parent.subagent(operation="status", job_id=worker.job_id)
            finally:
                os.kill(pid, signal.SIGCONT)
        else:
            status = self.parent.subagent(operation="status", job_id=worker.job_id)
            socket_path = ((child_of(status, worker.child_id) or {}).get("runtime") or {}).get(
                "controlSocket")
            if not socket_path or not os.path.exists(socket_path):
                return
            with SocketHijack(socket_path, "slow", delay=3):
                self.parent.subagent(operation="list")
                self.parent.subagent(operation="status", job_id=worker.job_id)

    def run(self) -> None:
        try:
            self.settle()
            for step in range(self.steps):
                ops = self.enabled()
                if not ops:
                    break
                self.run_op(self.rng.choice(ops))
                self.settle()
                if self.rng.random() < 0.3:
                    self.fault()
                    self.settle()
        finally:
            (self.world.out / f"fuzz-{self.seed}.json").write_text(json.dumps(
                {"seed": self.seed, "trace": self.trace, "model": self.model.log}, indent=1))
            self.model.close()


def run(world, args):
    seeds = ([int(args.seed, 0)] if args.seed
             else list(range(args.seed_base, args.seed_base + args.seeds)))
    failures = []
    for index, seed in enumerate(seeds):
        seed_world = world if index == 0 else World(f"{world.name}-{seed}")
        if index:
            seed_world.setup()
        started = time.monotonic()
        result = {"seed": seed, "steps": args.steps, "status": "pass", "detail": ""}
        try:
            Seed(seed_world, seed, args.steps).run()
            seed_world.check_violations()
            log(f"seed {seed}: pass in {time.monotonic() - started:.0f}s")
        except Exception as error:  # noqa: BLE001 - every seed runs
            result.update(status="FAIL", detail=str(error))
            log(f"seed {seed}: FAIL in {time.monotonic() - started:.0f}s: {error}")
            failures.append(f"seed {seed}: {error}")
        finally:
            result["seconds"] = round(time.monotonic() - started, 1)
            (seed_world.out / f"seed-{seed}-result.json").write_text(json.dumps(result, indent=2))
            # Failed Nix outputs are discarded. Keep replay data in the retained build log too.
            print("E2E_FUZZ_RESULT_JSON " + json.dumps(result), flush=True)
            trace = seed_world.out / f"fuzz-{seed}.json"
            if trace.exists():
                print("E2E_FUZZ_TRACE_JSON " + json.dumps(json.loads(trace.read_text())),
                      flush=True)
            if index:
                seed_world.teardown()
    if failures:
        raise Violation(" | ".join(failures) + " (replay with --seed N)")
