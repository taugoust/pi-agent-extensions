import test from "node:test";
import assert from "node:assert/strict";
import {
  maskKnownSecrets,
  redactCommandLine,
  redactStrings,
  registerKnownSecretValues,
} from "./redact-command.ts";
import { redactToolResult } from "./redact-tool-result.ts";
import { parseForgeCredentials, registerForgeTokenRedactions } from "./forge-token-values.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boundedToolResult,
  boundedToolResultText,
  normalizedToolResultText,
} from "./tool-result-text.ts";
const code =
  'const logLevel = "λ🚀";\nconst literal = \'{"content":[1,2],"slash":"\\\\"}\';\n'.repeat(100);
const source = { content: [{ type: "text", text: code }], details: { fixture: true } };
test(
  "old Read mid-JSON preview is irrecoverable; live boundary clips normalized code " + "instead",
  () => {
    const live = boundedToolResult(source);
    assert.equal(typeof live, "object");
    if (typeof live === "string") return;
    assert.equal(live.truncated, true);
    assert.equal(live.normalized, true);
    assert.ok(code.startsWith(live.preview));
    assert.ok(live.preview.includes("\n"));
    assert.ok(!live.preview.includes('"type":"text"'));
    assert.ok(!live.preview.includes("\ufffd"));
    assert.ok(Buffer.byteLength(JSON.stringify(live)) <= 2048);
  },
);
test("retained transport normalizes before clipping and explicitly flags truncation", () => {
  const text = boundedToolResultText(source);
  assert.ok(text.startsWith("const logLevel"));
  assert.ok(text.endsWith("\n[truncated]"));
  assert.ok(code.startsWith(text.slice(0, -"\n[truncated]".length)));
  assert.ok(Buffer.byteLength(text) <= 2048);
  assert.ok(!text.includes("\ufffd"));
});
test("both string-valued sources and text blocks preserve literal transport-shaped JSON", () => {
  const literal = '{"content":[{"type":"text","text":"literal file data"}],"isError":true}';
  for (const value of [
    literal,
    JSON.stringify(literal),
    { content: [{ type: "text", text: literal }] },
  ]) {
    assert.equal(normalizedToolResultText(value), typeof value === "string" ? value : literal);
  }
  assert.equal(
    normalizedToolResultText({
      content: [{ type: "text", text: "literal \\n and actual\nnewline λ🚀" }],
    }),
    "literal \\n and actual\nnewline λ🚀",
  );
});
test(
  "large typed result keeps useful output; large literal serialized source is not guessed " +
    "away",
  () => {
    const text = "hello ".repeat(12000),
      typed = { content: [{ type: "text", text }] };
    for (const input of [typed, JSON.stringify(typed)]) {
      const result = boundedToolResultText(input);
      assert.ok(result.endsWith("\n[truncated]"));
      assert.ok(
        (typeof input === "string" ? input : text).startsWith(
          result.slice(0, -"\n[truncated]".length),
        ),
      );
      assert.ok(Buffer.byteLength(result) <= 2048);
    }
  },
);
test("complete control sequences are removed before clipping useful output", () => {
  const text = "\x1b[31m".repeat(500) + "actual result";
  assert.equal(boundedToolResultText({ content: [{ type: "text", text }] }), "actual result");
  assert.equal(boundedToolResultText(text), "actual result");
});
test("MCP resource text is readable but media data and metadata never leak", () => {
  assert.equal(
    normalizedToolResultText({
      content: [{ type: "resource", resource: { uri: "test:///file", text: "actual file text" } }],
    }),
    "actual file text",
  );
  for (const type of ["video", "image", "audio", "future"])
    for (const extra of [{}, { size: 16 }, { foo: true }]) {
      const block = { type, mimeType: "x/binary", data: "PRIVATE_BINARY", ...extra };
      assert.doesNotMatch(normalizedToolResultText({ content: [block] }), /PRIVATE_BINARY/);
      assert.doesNotMatch(normalizedToolResultText(block), /PRIVATE_BINARY/);
    }
});
test("registered secrets are masked in output in raw and encoded forms", () => {
  const token = "fixture/+credential=123";
  const forms = [
    token,
    ...[token, `x-access-token:${token}`, `oauth2:${token}`, `alice:${token}`].map((value) =>
      Buffer.from(value).toString("base64"),
    ),
  ];
  registerKnownSecretValues([token.slice(0, 10), token, "", "ordi"], ["alice"]);
  for (const form of forms.flatMap((value) => [value, encodeURIComponent(value)]))
    assert.equal(redactCommandLine(`output ${form} ${form}`), "output *** ***");
  assert.equal(redactCommandLine("ordinary output"), "ordinary output");
});
test("forge configs include gh accounts and glab tokens without unrelated values", () => {
  const yaml =
    "github.com:\n  user: alice\n  users:\n    bob:\n      oauth_token: 'fixture-gh-123'\n" +
    '  git_protocol: https\nhosts:\n  gitlab.example:\n    username: "carol"\n' +
    "    token: fixture-glab-456 # comment\n  other:\n    token: fixture-glab-456";
  assert.deepEqual(parseForgeCredentials(yaml), {
    tokens: ["fixture-gh-123", "fixture-glab-456"],
    users: ["alice", "bob", "carol"],
  });
});
test("startup registers both forge configs once with explicit CLI config overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-redaction-"));
  try {
    writeFileSync(join(root, "hosts.yml"), "user: alice\noauth_token: startup/+gh=123");
    writeFileSync(join(root, "config.yml"), "token: startup/+glab=456");
    registerForgeTokenRedactions({
      GH_CONFIG_DIR: root,
      GLAB_CONFIG_DIR: root,
      GH_TOKEN: "startup/+env=789",
    });
    writeFileSync(join(root, "hosts.yml"), "oauth_token: later/+gh=789");
    registerForgeTokenRedactions({ GH_CONFIG_DIR: root, GLAB_CONFIG_DIR: root });
    assert.equal(
      redactCommandLine("startup/+gh=123 startup/+glab=456 startup/+env=789 later/+gh=789"),
      "*** *** *** later/+gh=789",
    );
    const fresh = await import("./forge-token-values.ts?unexpected-read");
    mkdirSync(join(root, "bad", "hosts.yml"), { recursive: true });
    writeFileSync(join(root, "bad", "config.yml"), "token: startup/+bad=012");
    assert.doesNotThrow(() =>
      fresh.registerForgeTokenRedactions({
        GH_CONFIG_DIR: join(root, "bad"),
        GLAB_CONFIG_DIR: join(root, "bad"),
      }),
    );
    assert.equal(redactCommandLine("startup/+bad=012"), "***");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("nested strings and separate secret arguments are masked without mutating input", () => {
  registerKnownSecretValues(["recursive/+value=123"]);
  const source = {
    values: ["--password", "unregistered-value", { token: "recursive/+value=123" }],
    ok: 1,
  };
  const snapshot = structuredClone(source);
  assert.deepEqual(redactStrings(source), {
    values: ["--password", "***", { token: "***" }],
    ok: 1,
  });
  assert.deepEqual(source, snapshot);
  assert.equal(redactStrings(null), null);
});
test("registered secrets are masked in unpadded base64url at every byte offset", () => {
  const token = "fixture/+credential=123";
  registerKnownSecretValues([token]);
  for (const prefix of ["", "x", "xy"])
    assert.equal(
      redactCommandLine(`output ${Buffer.from(prefix + token).toString("base64url")} end`),
      "output *** end",
    );
});
test("output masking hides registered secrets and leaves ordinary text unchanged", () => {
  const token = "fixture-output/+token=4567";
  registerKnownSecretValues([token]);
  const ordinary = [
    "## Basic usage",
    "cc -pthread main.c",
    "author=alice max_tokens=4096",
    "authorization: string;",
  ];
  const text = [...ordinary, `token ${token}`, Buffer.from(token).toString("base64")].join("\n");
  const expected = [...ordinary, "token ***", "***"].join("\n");
  assert.equal(maskKnownSecrets(text), expected);
  const masked = redactToolResult({
    content: [{ type: "text", text }],
    details: { lines: ordinary, argv: ["--password", "unregistered-value"], token },
    structuredContent: { text },
  });
  assert.deepEqual(masked, {
    content: [{ type: "text", text: expected }],
    details: { lines: ordinary, argv: ["--password", "unregistered-value"], token: "***" },
    structuredContent: { text: expected },
  });
});
test("serialized budget includes escaping and rejects invalid limits", () => {
  const result = boundedToolResult({
    content: [{ type: "text", text: '\u0001"\\\n'.repeat(3000) }],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
  assert.throws(() => boundedToolResult(source, 1));
  assert.throws(() => boundedToolResultText(source, 1));
});
