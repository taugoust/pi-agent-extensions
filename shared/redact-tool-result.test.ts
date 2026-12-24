import assert from "node:assert/strict";
import { test } from "node:test";
import { redactToolResult } from "./redact-tool-result.ts";

test("masks secrets in command output and leaves other output alone", () => {
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
  const secret = {
    toolName: "bash",
    input: { command: `git -c http.extraheader="Authorization: Bearer ${token}" fetch` },
    content: [
      { type: "text", text: `trace: header Authorization: Bearer ${token}\nTOKEN=${token}\n` },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ],
    structuredContent: { output: `token ${token}` },
  };
  const patch = redactToolResult(secret);
  assert.ok(patch);
  const text = (patch.content[0] as { text: string }).text;
  assert.ok(!text.includes(token));
  assert.ok(!JSON.stringify(patch.structuredContent).includes(token));
  assert.equal(patch.content[1], secret.content[1]);
  // The model's own arguments are not part of the patch.
  assert.ok(!("input" in patch));

  for (const toolName of ["read", "background_job"])
    assert.ok(redactToolResult({ ...secret, toolName }));
  assert.equal(redactToolResult({ ...secret, toolName: "write" }), undefined);

  const plain = "total 3\n-rw-r--r-- 1 theo users 42 README.md\nBasic authentication works\n";
  assert.equal(
    redactToolResult({ toolName: "bash", content: [{ type: "text", text: plain }] }),
    undefined,
  );
});
