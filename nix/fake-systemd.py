#!/usr/bin/env python3
"""Process-backed user-unit boundary for tests without a systemd user manager."""
import json
import os
import pathlib
import signal
import subprocess
import sys
import time

root = pathlib.Path(os.environ["TEST_SYSTEMD_STATE"])
root.mkdir(parents=True, exist_ok=True)
args = sys.argv[1:]

def record(unit):
    return root / (unit.removesuffix(".service") + ".json")

def alive(pid):
    try:
        return pathlib.Path(f"/proc/{pid}/stat").read_text().split(") ")[1][0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        # The process exited between opening and reading its stat file.
        return False

if pathlib.Path(sys.argv[0]).name == "systemd-run":
    unit = args[args.index("--unit") + 1]
    if "--scope" in args:
        # A scope runs its command in this process, so the caller's terminal stays attached.
        record(unit).write_text(json.dumps({"pid": os.getpid()}))
        command = args[args.index("--") + 1:]
        os.execvp(command[0], command)
    cwd_index = args.index("--working-directory")
    cwd = args[cwd_index + 1]
    command = args[cwd_index + 2:]
    child = subprocess.Popen(command, cwd=cwd, start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
    record(unit).write_text(json.dumps({"pid": child.pid}))
    sys.exit(0)

verb = args[1]
unit = next((arg for arg in args if arg.endswith((".service", ".scope"))), "")
file = record(unit)
if not file.exists():
    if unit.endswith(".scope") and verb == "show":
        print("inactive")
        sys.exit(0)
    sys.stderr.write("Unit not loaded\n")
    sys.exit(5 if unit.endswith(".scope") else 1)
pid = json.loads(file.read_text())["pid"]
if verb == "show":
    if any("ActiveState" in arg for arg in args):
        print("active" if alive(pid) else "inactive")
    else:
        print("0")
elif verb == "stop" and unit.endswith(".scope"):
    # Like systemd, stop the whole process group and return once it is gone.
    for sig, wait in ((signal.SIGTERM, 5), (signal.SIGKILL, 5)):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                break
        deadline = time.monotonic() + wait
        while alive(pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        if not alive(pid):
            break
    file.unlink(missing_ok=True)
elif verb in ("stop", "kill"):
    sig = args[args.index("--signal") + 1] if "--signal" in args else "SIGKILL"
    try:
        os.killpg(pid, getattr(signal, sig))
    except ProcessLookupError:
        pass
elif verb == "reset-failed":
    file.unlink(missing_ok=True)
else:
    raise SystemExit(f"Unexpected systemctl operation {verb}")
