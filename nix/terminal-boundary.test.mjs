import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { terminalViolations } from "./terminal-boundary.mjs";

test("terminal boundary rejects commands and permits backend, metadata and fixtures", () => {
  const direct = String.raw`import { spawnSync as launch } from "node:child_process";
launch("\u0074mux", ["-S", socket, "list-panes"]);`;
  for (const extension of ["ts", "js", "mjs"])
    assert.deepEqual(terminalViolations(`consumer/new.${extension}`, direct), [2]);
  for (const command of [
    'const tool = "tm" + "ux"; const launch = spawn; launch(tool);',
    'const tool = "tmux"; spawn(`${tool}`);',
    'const tool = "tmux"; spawn(tool); function other(tool = "bash") {}',
    "const command = `exec /usr/bin/tmux -S ${socket} list-panes`;",
    'const config = "set-option -g status off\\n";',
    'const text = "tmux refresh-client -S"; writeFile(path, text);',
  ])
    assert.ok(terminalViolations("consumer/new.ts", command).length);
  for (const [file, command] of [
    ["consumer/new.sh", 'timeout 5s tmux -S "$socket" list-panes'],
    ["consumer/new.sh", "if tmux has-session -t private; then :; fi"],
    ["consumer/new.sh", "tmux resize-pane -t %1 -x 80"],
    ["consumer/new.nix", 'command = "${pkgs.tmux}/bin/tmux refresh-client -S";'],
    ["terminal/other.ts", direct],
  ])
    assert.ok(terminalViolations(file, command).length);
  for (const file of ["terminal/tmux.ts", "README.md"])
    assert.deepEqual(terminalViolations(file, direct), []);
  const prose = `const m = {execution: "tmux", tmux_socket: "s", format: "#{pane_id}"};
function launchShell(){const description = "tmux refresh-client -S";
new Error("tmux returned no pane"); finish("lost", null, "tmux pane exited");}`;
  assert.deepEqual(terminalViolations("consumer/schema.ts", prose), []);
  assert.deepEqual(terminalViolations("schema.nix", 'values = [ "tmux" "native" ];'), []);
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
