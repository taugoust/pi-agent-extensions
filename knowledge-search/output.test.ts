import assert from "node:assert/strict";
import { it } from "node:test";
import { boundText } from "./index.js";

it("preserves output within the byte and line limits", () => {
  const text = "A short note.\nA second line.";
  assert.equal(boundText(text), text);
});

it("counts the truncation notice inside the output line limit", () => {
  const text = Array.from({ length: 2500 }, (_, index) => `Line ${index}`).join("\n");
  const output = boundText(text);
  assert.ok(output.split("\n").length <= 2000);
  assert.ok(output.startsWith("Line 0\n"));
  assert.ok(output.length < text.length);
});

it("bounds UTF-8 output bytes rather than characters", () => {
  const text = "🌸".repeat(30_000);
  const output = boundText(text);
  assert.ok(Buffer.byteLength(output, "utf8") <= 50 * 1024);
  assert.ok(output.length < text.length);
});
