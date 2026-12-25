"""Put an automatic reap between resume's admission check and its successor gate.
Only external tmux commands are held. No manager method or state is replaced.
"""

import os
import shlex
import shutil
import signal
from pathlib import Path

from e2e import (CFG, Outcome, Text, Violation, completion_wake, launch, pid_alive, read_json,
                 run, wait_until, worker_pid)


def race(world, stuck=False):
    parent = world.start_parent()
    agent = world.agent("w1").play([Outcome(), Text("Finished the first attempt.")], then="stop")
    worker = launch(parent, "w1")
    pid = worker_pid(world, worker)
    completion_wake(parent, worker.job_id, child_id=worker.child_id)
    agent.join()
    if not pid_alive(pid):
        raise Violation("the worker exited before the resume race could be injected")
    manifest = Path(agent.requests[-1].raw["manifest"])
    group_file = manifest.parent.parent.parent / "groups" / f"{worker.job_id}.json"
    initial = next(child for child in read_json(group_file)["children"]
                   if child["childId"] == worker.child_id)
    world.trace("race", boundary="before resume", state=initial["state"],
                launch=(initial.get("launch") or {}).get("rec"), exited=initial.get("exited"))

    successor = Path(f"/home/alice/e2e-successor-{world.parent_pid}.json")
    successor.unlink(missing_ok=True)
    entered = world.root / "inspect-entered"
    release = world.root / "inspect-release"
    claim = world.root / "inspect-claim"
    snapshot = world.root / "inspect-snapshot"
    reaping = world.root / "reap-entered"
    reap_claim = world.root / "reap-claim"
    real = shutil.which("tmux", path=CFG["path"])
    q = lambda path: shlex.quote(str(path))  # noqa: E731
    trap = "trap '' TERM INT HUP; " if stuck else ""
    world.set_tool_fault("tmux",
        'case "$*" in *\'#{pane_dead}\'*)\n'
        f'  if mkdir {q(claim)} 2>/dev/null; then\n'
        f'    {q(real)} "$@" > {q(snapshot)} || exit $?\n'
        f'    touch {q(entered)}\n'
        f'    while ! test -e {q(release)}; do sleep 0.05; done\n'
        f'    cat {q(snapshot)}; exit 0\n'
        '  fi\n'
        # The death-proof inspection precedes this record and must run freely. The first
        # inspection after it belongs to the reserved automatic reap, before expensive cleanup.
        f'  if grep -q \'"prepare_reap"\' {q(group_file)} '
        f'&& mkdir {q(reap_claim)} 2>/dev/null; then\n'
        f'    touch {q(reaping)}; {trap}sleep {600 if stuck else 2}\n'
        '  fi;; esac\n'
        f'exec {q(real)} "$@"\n')
    try:
        call = parent.start_call("subagent", {"operation": "resume", "task_id": worker.task_id,
                                               "message": "RESUME_TOKEN continue."})
        wait_until(entered.exists, 20, "resume to inspect the prior worker")
        world.trace("race", boundary="resume inspection")
        # A normal finished-worker exit removes its socket. A SIGKILL leaves an endpoint whose
        # retry window can outlast the inspection fault, so use the real graceful shutdown here.
        os.kill(pid, signal.SIGTERM)
        agent.pending = None
        wait_until(lambda: not pid_alive(pid), 10, "the prior worker to exit")
        Path(read_json(manifest)["controlSocket"]).unlink(missing_ok=True)
        wait_until(reaping.exists, 20, "the reserved automatic reap's inspection", every=0.05)
        group = read_json(group_file) or {}
        child = next((child for child in group.get("children", [])
                      if child.get("childId") == worker.child_id), {})
        if not (child.get("cleanupRequests") or {}).get("prepare_reap"):
            raise Violation("the automatic reap did not persist its cleanup request")
        world.trace("race", boundary="automatic reap reserved")
        release.touch()
        result = call.wait()
        observed = read_json(successor) or {}
        world.trace("race", boundary="successor entry", observed=observed)
        if observed.get("childId") != worker.child_id:
            raise Violation("the injected race never reached the successor gate")
        if result.is_error:
            if stuck:
                return  # A visible, bounded refusal is the correct stuck-cleanup outcome.
            raise Violation(f"resume lost to the automatic reap. {result.text[:300]}")
        request = agent.next_request(60, "the resumed worker's turn")
        if not any(m.role == "user" and "RESUME_TOKEN" in m.text for m in request.messages):
            raise Violation("resume succeeded without delivering its message to the new attempt")
    finally:
        release.touch()
        world.set_tool_fault("tmux", "")
        if stuck:
            run("pkill -KILL -f 'sleep 600' || true", check=False)
