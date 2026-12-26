"""Exercise the fixture against a local RPC peer without starting Pi."""
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest


FIXTURE = pathlib.Path(os.environ.get("RPC_FIXTURE", pathlib.Path(__file__).with_name("rpc.py")))
PEER = r'''
import json
import os
import pathlib
import sys

config = pathlib.Path(os.environ["PI_CODING_AGENT_DIR"]) / "extensions" / "pi-openai-fast-mode"
config.mkdir(parents=True)
config = config / "config.json"
config.write_text(json.dumps({"enabled": False}))
for line in sys.stdin:
    request = json.loads(line)
    response = {"id": request["id"], "type": "response", "success": True}
    if request["type"] == "get_commands":
        response["data"] = {"commands": [{"name": "fast"}]}
    else:
        argument = request["message"].split()[1:]
        previous = json.loads(config.read_text())["enabled"]
        enabled = argument == ["on"] or (argument not in (["on"], ["off"]) and not previous)
        config.write_text(json.dumps({"enabled": enabled}))
    # One atomic write makes the notification and response readable together.
    # A text readline may prefetch both even though select only sees the pipe.
    notification = {"type": "extension_ui_request", "method": "setStatus"}
    os.write(1, (json.dumps(notification) + "\n" + json.dumps(response) + "\n").encode())
'''


class RpcFixtureTest(unittest.TestCase):
    def test_coalesced_notification_and_response(self):
        with tempfile.TemporaryDirectory() as home:
            peer = pathlib.Path(home) / "pi"
            peer.write_text(f"#!{sys.executable}\n" + PEER)
            peer.chmod(0o700)
            env = {"HOME": home, "PATH": os.environ["PATH"]}
            with tempfile.TemporaryFile(mode="w+") as output:
                result = subprocess.run(
                    [sys.executable, str(FIXTURE), str(peer), "unused",
                     str(pathlib.Path(home) / "agent")],
                    env=env, stdout=output, stderr=subprocess.STDOUT, timeout=30,
                )
                output.seek(0)
                self.assertEqual(result.returncode, 0, output.read())


if __name__ == "__main__":
    unittest.main()
