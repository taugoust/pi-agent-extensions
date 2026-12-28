import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { terminalViolations } from "./terminal-boundary.mjs";

test("terminal boundary rejects commands and permits backend, metadata and fixtures", () => {
  const direct = String.raw`import { spawnSync as launch } from "node:child_process";
launch("\u0074mux", ["-S", socket, "list-panes"]);`;
  for (const extension of ["ts", "js", "mjs"])
    assert.deepEqual(terminalViolations(`consumer/new.${extension}`, direct), [2]);
  assert.deepEqual(
    terminalViolations(
      "consumer/new.ts",
      'const tool = "tm" + "ux"; const launch = spawn; launch(tool);',
    ),
    [1],
  );
  for (const [file, command] of [
    ["consumer/new.ts", "const command = `exec /usr/bin/tmux -S ${socket} list-panes`;"],
    ["consumer/new.sh", 'timeout 5s tmux -S "$socket" list-panes'],
    ["consumer/new.nix", 'command = "${pkgs.tmux}/bin/tmux -S $socket list-panes";'],
    ["consumer/config.ts", 'const config = "set-option -g status off\\n";'],
  ])
    assert.deepEqual(terminalViolations(file, command), [1]);
  assert.deepEqual(terminalViolations("terminal/tmux.ts", direct), []);
  assert.deepEqual(terminalViolations("README.md", direct), []);
  assert.deepEqual(terminalViolations("terminal/other.ts", direct), [2]);
  assert.deepEqual(
    terminalViolations(
      "consumer/schema.ts",
      'const metadata = { execution: "tmux", tmux_socket: "socket", format: "#{pane_id}" };',
    ),
    [],
  );
  for (const file of [
    "subagent/tui-root-test-extension.ts",
    "subagent/tui-worker-tmux.test.ts",
    "spec/launch/diff/tui.mjs",
    "tests/pi-auto-goal/run-private-tmux.sh",
    "nix/subagent-profiles-check/driver.sh",
  ])
    assert.deepEqual(
      terminalViolations(file, readFileSync(new URL(`../${file}`, import.meta.url), "utf8")),
      [],
    );
});
