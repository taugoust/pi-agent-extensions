"""Parent background jobs: start, output, list, cancel, reap, and the completion wake."""

import time

from e2e import Violation, job_gate, job_notice, mentions, wait_until


def job_id(result):
    found = result.find("job_id") or result.find("id")
    if not found:
        raise Violation(f"background_job start returned no job id: {result!r}")
    return found


def run(world, args):
    parent = world.start_parent()
    command, gate = job_gate(world, "one")
    start = parent.call("background_job", {"action": "start", "command": command, "name": "gated"})
    if start.is_error:
        raise Violation(f"job start failed: {start.text[:300]}")
    job = job_id(start)

    def started():
        out = parent.call("background_job", {"action": "output", "job_id": job})
        return not out.is_error and "job-one-started" in out.text

    wait_until(started, 30, "job output", every=1)
    listed = parent.call("background_job", {"action": "list"})
    if listed.is_error or not mentions(listed.text + str(listed.details), job):
        raise Violation("list does not show the running job")
    since = time.time()
    gate.touch()
    parent.wait_wake(job_notice(job), "the job completion wake", since=since)
    out = parent.call("background_job", {"action": "output", "job_id": job})
    if "job-one-done" not in out.text:
        raise Violation(f"output misses the job's last line: {out.text[:300]}")
    if parent.call("background_job", {"action": "reap", "job_id": job}).is_error:
        raise Violation("reap of a finished job failed")

    # Cancel stops a running job and its owner learns the result.
    command, _ = job_gate(world, "two")
    second = job_id(parent.call("background_job", {"action": "start", "command": command}))
    cancel = parent.call("background_job", {"action": "cancel", "job_id": second})
    if cancel.is_error:
        raise Violation(f"cancel failed: {cancel.text[:300]}")
    unit = f"pi-job-{second}.service"

    def stopped():
        from e2e import run as sh
        state = sh(["systemctl", "--user", "show", "-p", "ActiveState", "--value", unit],
                   check=False).strip()
        return state in {"inactive", "failed", ""}

    wait_until(stopped, 30, "the cancelled job's unit to stop")
    status = parent.call("background_job", {"action": "status", "job_id": second})
    if status.is_error or "running" in status.text.lower().split()[:3]:
        raise Violation(f"a cancelled job still reports running: {status.text[:200]}")
