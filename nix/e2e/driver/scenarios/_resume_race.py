"""Put an automatic reap between resume's admission check and its successor gate.
Only external Git and tmux commands are held. No manager method or state is replaced.
"""

import os
import shlex
import shutil
import signal

from e2e import (CFG, Outcome, Text, Violation, completion_wake, launch, pid_alive, run,
                 wait_until, worker_pid)


def race(world, stuck=False):
    parent = world.start_parent()
    agent = world.agent("w1").play([Outcome(), Text("Finished the first attempt.")], then="stop")
    worker = launch(parent, "w1", worktree=True)
    pid = worker_pid(world, worker)
    completion_wake(parent, worker.job_id, child_id=worker.child_id)
    agent.join()
    if not pid_alive(pid):
        raise Violation("the worker exited before the resume race could be injected")

    # Resume's initial refresh sees an idle, finished worker with a delivered completion. Its
    # post-admission tmux inspection then stops here. Other inspections continue normally.
    entered = world.root / "inspect-entered"
    release = world.root / "inspect-release"
    claim = world.root / "inspect-claim"
    snapshot = world.root / "inspect-snapshot"
    shim = world.root / "shims" / "tmux"
    real = shutil.which("tmux", path=CFG["path"])
    q = lambda path: shlex.quote(str(path))  # noqa: E731
    shim.write_text(
        '#!/bin/sh\ncase "$*" in *\'#{pane_dead}\'*)\n'
        f'  if mkdir {q(claim)} 2>/dev/null; then\n'
        f'    {q(real)} "$@" > {q(snapshot)} || exit $?\n'
        f'    touch {q(entered)}\n'
        f'    while ! test -e {q(release)}; do sleep 0.05; done\n'
        f'    cat {q(snapshot)}; exit 0\n'
        '  fi;; esac\n'
        f'exec {q(real)} "$@"\n')
    shim.chmod(0o755)
    world.slow_git(600 if stuck else 2, unkillable=stuck)
    try:
        call = parent.start_call("subagent", {"operation": "resume", "task_id": worker.task_id,
                                               "message": "RESUME_TOKEN continue."})
        wait_until(entered.exists, 20, "resume to inspect the prior worker")
        # The saved tmux snapshot says live. The next fresh inspection will prove it dead.
        os.kill(pid, signal.SIGKILL)
        agent.pending = None
        wait_until(lambda: not pid_alive(pid), 10, "the prior worker to exit")
        # The periodic refresh notices that death and reserves an automatic reap. Its first
        # Git command is the observable proof that cleanup has started outside resume.
        wait_until(lambda: world.git_calls(), 20, "the automatic reap's Git command", every=0.1)
        if not stuck:
            # The command already running waits two seconds. Later Git calls run normally.
            world.slow_git(0)
        release.touch()
        result = call.wait()
        if result.is_error:
            if stuck:
                return  # A visible, bounded refusal is the correct stuck-cleanup outcome.
            raise Violation(f"resume lost to the automatic reap: {result.text[:300]}")
        request = agent.next_request(60, "the resumed worker's turn")
        if not any(m.role == "user" and "RESUME_TOKEN" in m.text for m in request.messages):
            raise Violation("resume succeeded without delivering its message to the new attempt")
    finally:
        release.touch()
        shim.unlink(missing_ok=True)
        world.slow_git(0)
        if stuck:
            run("pkill -KILL -f 'sleep 600' || true", check=False)
