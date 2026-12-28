"""Smoke-test the built CLI and a private foreground server without a user bus."""

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


hc, version = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="hc-", dir=os.environ["TMPDIR"]) as root:
    root = Path(root)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(root / "home"),
        "XDG_RUNTIME_DIR": str(root / "run"),
        "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_STATE_HOME": str(root / "state"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "HC_SESSION": "check",
        "HC_SOCKET": str(root / "run" / "c.sock"),
    }
    for key in ("HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        Path(env[key]).mkdir(mode=0o700)

    def cli(*args):
        return subprocess.check_output([hc, *args], env=env, text=True, timeout=5)

    assert cli("--version").strip() == f"hc {version}"
    with (root / "server.log").open("w+") as log:
        server = subprocess.Popen([hc, "serve"], env=env, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 10
            while True:
                assert server.poll() is None, "Private hc server exited before readiness"
                try:
                    with socket.socket(socket.AF_UNIX) as client:
                        client.connect(env["HC_SOCKET"])
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Private hc server did not become ready")
                    time.sleep(0.05)

            status = json.loads(cli("server", "status", "--json"))
            assert status["pid"] == server.pid
            cli("server", "stop")
            assert server.wait(timeout=5) == 0
            assert not Path(env["HC_SOCKET"]).exists()
            assert not list(Path(env["XDG_RUNTIME_DIR"]).glob("*.sock"))
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait(timeout=3)
            log.seek(0)
            print(log.read(), end="")
