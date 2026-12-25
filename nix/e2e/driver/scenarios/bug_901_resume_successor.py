"""Resume of a cancelled worker continues its task, even when an automatic reap of the
stopped attempt runs at the same time."""

import os
import signal
import time

from e2e import (Await, Hang, Outcome, Violation, launch, pid_alive, wait_status, wait_until,
                 worker_pid)

ISSUE = "#901"
# Resume this long after the cancelled Pi is gone, which is when the automatic reap starts.
DELAYS = [0.0, 0.3, 0.8, 1.5]


def run(world, args):
    parent = world.start_parent()
    for index, delay in enumerate(DELAYS):
        channel = f"r{index}"
        agent = world.agent(channel).play([
            Hang(),
            Await(lambda m: m.role == "user" and "RESUME_TOKEN" in m.text, "the resume message",
                  timeout=180, mark="resumed"),
            Outcome(),
        ])
        worker = launch(parent, channel)
        pid = worker_pid(world, worker)
        agent.wait_mark("hang")
        wait_status(parent, worker, {"running"})
        if parent.subagent(operation="cancel", job_id=worker.job_id).is_error:
            raise Violation("cancel failed")
        # Let the cancel notice reach the parent, so the stopped attempt reaps on its own.
        parent.end_turn()
        # The cancelled Pi ends. Revisions where cancel leaves it running (#897) get it ended
        # here, as it was in the incident, so the same race is reachable.
        try:
            wait_until(lambda: not pid_alive(pid), 5, "the cancelled Pi to go away", every=0.1)
        except Violation:
            os.kill(pid, signal.SIGTERM)
            wait_until(lambda: not pid_alive(pid), 30, "the cancelled Pi to exit", every=0.1)
        # A tmux server that stalls for a moment keeps the automatic reap of the stopped
        # attempt running, so resume meets it.
        tmux_pid = int(world.tmux("display-message", "-p", "#{pid}"))
        # The parent needs a turn before tmux stalls, since typing into it needs tmux.
        parent.wait_turn()
        time.sleep(delay)
        os.kill(tmux_pid, signal.SIGSTOP)
        try:
            call = parent.start_call("subagent", {"operation": "resume",
                                                  "task_id": worker.task_id,
                                                  "message": "RESUME_TOKEN continue."})
            time.sleep(2.5)
        finally:
            os.kill(tmux_pid, signal.SIGCONT)
        resume = call.wait()
        if resume.is_error:
            raise Violation(f"resume {delay}s after the cancelled Pi exited failed: "
                            f"{resume.text[:300]}")
        agent.wait_mark("resumed", timeout=120)
        parent.subagent(operation="cancel", job_id=resume.find("job_id") or worker.job_id)
        agent.stop()
