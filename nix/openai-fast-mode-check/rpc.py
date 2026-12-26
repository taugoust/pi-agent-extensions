# Usage: python3 rpc.py PI EXTENSION AGENT_DIR
import json
import os
import pathlib
import select
import subprocess
import sys
import tempfile
import time

pi, extension, agent = sys.argv[1:]
env = dict(os.environ)
env.update({"PI_OFFLINE": "1", "PI_CODING_AGENT_DIR": agent,
            "HOME": str(pathlib.Path(agent).parent)})
stderr_file = tempfile.TemporaryFile()
process = subprocess.Popen([
    pi, "--mode", "rpc", "--no-session", "--no-extensions", "--extension", extension,
    "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr_file, env=env)


def request(message_type, **extra):
    request.i += 1
    payload = {"id": request.i, "type": message_type, **extra}
    process.stdin.write((json.dumps(payload) + "\n").encode())
    process.stdin.flush()
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        # Drain complete lines before checking the pipe. A buffered text readline
        # can prefetch the response along with a notification, leaving select blind.
        while b"\n" in request.pending:
            line, _, request.pending = request.pending.partition(b"\n")
            message = json.loads(line)
            if message.get("id") == request.i:
                if message.get("error"):
                    raise RuntimeError(message)
                return message
        ready, _, _ = select.select([process.stdout], [], [], 0.2)
        if not ready:
            continue
        chunk = os.read(process.stdout.fileno(), 65536)
        if not chunk:
            raise RuntimeError(f"pi closed stdout while waiting for {payload}")
        request.pending += chunk
    raise RuntimeError(f"timed out waiting for {payload}")


request.i = 0
request.pending = b""


def wait_enabled(config, value, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if json.loads(config.read_text()).get("enabled") is value:
                return
        except (FileNotFoundError, json.JSONDecodeError):
            # The file can be absent or incomplete while the async save runs.
            pass
        time.sleep(0.05)
    raise RuntimeError(f"fast mode did not persist {value}")


try:
    config = pathlib.Path(agent) / "extensions" / "pi-openai-fast-mode" / "config.json"
    # Startup includes loading Pi and the extension under shared build-host load.
    # Wait for the session_start save before starting the normal RPC request budget.
    wait_enabled(config, False, timeout=60)

    commands = request("get_commands")
    encoded = json.dumps(commands)
    if encoded.count('"fast"') != 1:
        raise RuntimeError(f"fast command was not loaded exactly once: {encoded}")

    expected = [("on", True), ("off", False), ("", True), ("toggle", False)]
    for argument, value in expected:
        suffix = f" {argument}" if argument else ""
        request("prompt", message=f"/fast{suffix}")
        wait_enabled(config, value)
finally:
    try:
        process.stdin.close()
    except BrokenPipeError:
        pass
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    process.stdout.close()
    stderr_file.seek(0)
    stderr = stderr_file.read().decode(errors="replace")
    stderr_file.close()
    if stderr.strip():
        raise RuntimeError(f"unexpected pi stderr: {stderr}")
