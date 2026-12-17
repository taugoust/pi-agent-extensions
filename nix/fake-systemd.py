#!/usr/bin/env python3
"""Process-backed user-unit boundary for tests without a systemd user manager."""
import json
import os
import pathlib
import signal
import subprocess
import sys

root = pathlib.Path(os.environ["TEST_SYSTEMD_STATE"])
root.mkdir(parents=True, exist_ok=True)
args = sys.argv[1:]

def record(unit):
    return root / (unit.removesuffix(".service") + ".json")

def alive(pid):
    try:
        return pathlib.Path(f"/proc/{pid}/stat").read_text().split(") ")[1][0] != "Z"
    except FileNotFoundError:
        return False

if pathlib.Path(sys.argv[0]).name == "systemd-run":
    unit = args[args.index("--unit") + 1]
    cwd_index = args.index("--working-directory")
    cwd = args[cwd_index + 1]
    command = args[cwd_index + 2:]
    child = subprocess.Popen(command, cwd=cwd, start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
    record(unit).write_text(json.dumps({"pid": child.pid}))
    sys.exit(0)

verb = args[1]
unit = next((arg for arg in args if arg.endswith(".service")), "")
file = record(unit)
if not file.exists():
    sys.stderr.write("Unit not loaded\n")
    sys.exit(1)
pid = json.loads(file.read_text())["pid"]
if verb == "show":
    if any("ActiveState" in arg for arg in args):
        print("active" if alive(pid) else "inactive")
    else:
        print("0")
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
