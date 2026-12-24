import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { redactCommandLine } from "./redact-command.ts";
import { loadForgeCredentials, registerForgeTokenRedactions } from "./forge-token-values.ts";
import { redactToolResult } from "./redact-tool-result.ts";

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

// Fake credentials with characters that URL encoding changes.
const TOKEN = "gho_Ab1Cd2Ef3Gh4Ij5+Kl6/Mn7=Op8";
const GLAB_TOKEN = "0123456789abcdef".repeat(4);
// A plain value that no token format rule matches, so only the known values can mask it.
const SECOND_TOKEN = "Qr1St2Uv3Wx4Yz5Ab6";

test("masks known forge token values in commands, output and URLs", () => {
  const xdg = mkdtempSync(join(tmpdir(), "pae-forge-tokens-"));
  const home = join(xdg, "home");
  try {
    mkdirSync(join(xdg, "gh"), { recursive: true });
    writeFileSync(
      join(xdg, "gh", "hosts.yml"),
      [
        "github.com:",
        "    user: fake-octocat",
        `    oauth_token: ${TOKEN}`,
        "    git_protocol: https",
        "other.example:",
        "    users:",
        "        fake-second:",
        `            oauth_token: ${SECOND_TOKEN}`,
        "",
      ].join("\n"),
    );
    mkdirSync(join(xdg, "glab-cli"), { recursive: true });
    writeFileSync(
      join(xdg, "glab-cli", "config.yml"),
      ["hosts:", "    gitlab.example:", `        token: ${GLAB_TOKEN}`, ""].join("\n"),
    );

    // A directory with no config files is a quiet no-op.
    const empty = join(xdg, "empty");
    mkdirSync(empty);
    assert.deepEqual(loadForgeCredentials({ XDG_CONFIG_HOME: empty }, home), {
      tokens: [],
      users: [],
    });

    registerForgeTokenRedactions({ XDG_CONFIG_HOME: xdg }, home);
    const redactionHook = (globalThis as any).__paeRedactV1;
    assert.equal(typeof redactionHook.redact, "function");

    // The basic auth header from the earlier leak, and the other basic auth users.
    const header = base64(`x-access-token:${TOKEN}`);
    const headerCommand = `git -c "http.extraheader=AUTHORIZATION: basic ${header}" fetch`;
    const maskedHeader = redactCommandLine(headerCommand);
    assert.ok(!maskedHeader.includes(header));
    assert.ok(!maskedHeader.includes(TOKEN));
    for (const credential of [`oauth2:${TOKEN}`, `fake-octocat:${TOKEN}`]) {
      const form = base64(credential);
      assert.ok(!redactCommandLine(`git -c http.extraheader=${form} x`).includes(form));
    }

    // The raw base64 of the token, and the raw token printed by a command.
    assert.ok(!redactCommandLine(`printf %s ${base64(TOKEN)}`).includes(base64(TOKEN)));
    const rawOutput = `trace: token ${TOKEN}\n`;
    const patch = redactToolResult({
      toolName: "bash",
      content: [{ type: "text", text: rawOutput }],
    });
    assert.ok(patch);
    assert.ok(!(patch.content[0] as { text: string }).text.includes(TOKEN));

    // The URL-encoded value, in a command and in output.
    const encoded = encodeURIComponent(TOKEN);
    assert.notEqual(encoded, TOKEN);
    const urlCommand = `curl "https://example.invalid/?token=${encoded}"`;
    assert.ok(!redactCommandLine(urlCommand).includes(encoded));
    const urlPatch = redactToolResult({
      toolName: "bash",
      content: [{ type: "text", text: `https://example.invalid/?t=${encoded}\n` }],
    });
    assert.ok(urlPatch);
    assert.ok(!(urlPatch.content[0] as { text: string }).text.includes(encoded));

    // Values from another host and from glab are known too.
    assert.ok(!redactCommandLine(`echo ${SECOND_TOKEN}`).includes(SECOND_TOKEN));
    const secondForm = base64(`fake-second:${SECOND_TOKEN}`);
    assert.ok(!redactCommandLine(`echo ${secondForm}`).includes(secondForm));
    assert.ok(!redactCommandLine(`echo ${GLAB_TOKEN}`).includes(GLAB_TOKEN));

    // The hook masks the same way and never returns a known value.
    assert.ok(!redactionHook.redact(`echo ${header}`).includes(header));

    // An unrelated base64 string and prose stay as they are.
    const unrelated = base64("hello, nothing secret here");
    assert.equal(redactCommandLine(`echo ${unrelated}`), `echo ${unrelated}`);
    assert.equal(
      redactCommandLine("token: the cache is warm and basic authentication works"),
      "token: the cache is warm and basic authentication works",
    );

    // glab 64-hex OAuth tokens and YAML token and oauth_token lines, with a fake value that
    // is not in any config file.
    const unregisteredHex = "fedcba9876543210".repeat(4);
    assert.equal(redactCommandLine(`    token: ${unregisteredHex}`), "    token: ***");
    assert.equal(redactCommandLine("oauth_token: fake-value-x9Kd0qLm"), "oauth_token: ***");
    assert.equal(redactCommandLine('token: "fake-value-x9Kd0qLm"'), 'token: "***"');
    assert.equal(redactCommandLine("token: none"), "token: none");
  } finally {
    rmSync(xdg, { recursive: true, force: true });
  }
});
