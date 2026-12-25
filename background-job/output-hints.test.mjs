import assert from "node:assert/strict";
import { outputTail, selectLines } from "./output-hints.js";

// Output tails keep the last lines within the byte limit.
const many = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const tail = outputTail(many);
assert.equal(tail.lineCount, 40);
assert.equal(tail.tail.split("\n").length, 20);
assert.equal(tail.tail.split("\n").at(-1), "line 40");
assert.ok(Buffer.byteLength(outputTail("x".repeat(5000)).tail) <= 1503);
assert.equal(outputTail("").lineCount, 0);

// action=output can filter lines and take them from either end.
const text = "build a\ntest x\nbuild b\ntest y\nbuild c";
assert.deepEqual(selectLines(text, { match: "build" }), {
  text: "build a\nbuild b\nbuild c",
  matched: 3,
});
assert.deepEqual(selectLines(text, { match: "build", lines: 2 }), {
  text: "build b\nbuild c",
  matched: 3,
});
assert.deepEqual(selectLines(text, { match: "build", lines: 2, from: "start" }), {
  text: "build a\nbuild b",
  matched: 3,
});
assert.deepEqual(selectLines(text, { lines: 1 }), { text: "build c" });
assert.deepEqual(selectLines(text, { match: "nothing" }), { text: "", matched: 0 });

console.log("background-job output hint checks passed");
