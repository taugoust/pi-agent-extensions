import assert from "node:assert/strict";
import test from "node:test";
import { parseDot } from "./graph.mjs";

function dot(raw, { legacy = false, seed = ["init"] } = {}) {
  const fields = {
    clean: "TRUE",
    controls: "TRUE",
    coverage: "TRUE",
    intent: "FALSE",
    hung: "FALSE",
    pending: "0",
    responseRank: "0",
    continuation: "FALSE",
    watchHung: "FALSE",
    seedTrace: JSON.stringify(`<<${seed.map((item) => JSON.stringify(item)).join(", ")}>>`),
    trapClass: JSON.stringify(""),
    actor: JSON.stringify("setup"),
    last: JSON.stringify("init"),
    pc: "0",
    raw: legacy ? JSON.stringify(raw) : raw,
  };
  const label = `[${Object.entries(fields)
    .map(([key, value]) => `${key} |-> ${value}`)
    .join(", ")}]`;
  return `digraph G {\n1 [label=${JSON.stringify(label)}];\n}\n`;
}

function view(raw, options) {
  return parseDot(dot(raw, options)).nodes.get("1");
}

test("record raw VIEW is identical to legacy whole-state string observation", () => {
  const raw = '[s |-> [up |-> TRUE, attempts |-> (<<"t1", 1>> :> [proc |-> FALSE])], pc |-> 0]';
  assert.deepEqual(view(raw), view(raw, { legacy: true }));
});

test("raw record delimiters ignore nested strings, escapes and fake field text", () => {
  const literal = 'raw |-> [fake] and \\"quoted\\" [ ]';
  const raw =
    `[s |-> [text |-> ${JSON.stringify(literal)}, ` +
    'lock |-> [Free |-> [tag |-> "UNIT"]]], rpc |-> <<>>]';
  const options = { seed: ["init", "raw |-> [not the raw field]"] };
  assert.deepEqual(view(raw, options), view(raw, { ...options, legacy: true }));
  assert.ok(view(raw, options).raw.includes(JSON.stringify(literal)));
});

test("raw observation retains ownership, unread data, intent and locks", () => {
  const base =
    '[s |-> [intent |-> FALSE, lock |-> "free", scanned |-> 0], oldOwned |-> {}, text |-> "a b"]';
  const variants = [
    base.replace("intent |-> FALSE", "intent |-> TRUE"),
    base.replace('lock |-> "free"', 'lock |-> "held"'),
    base.replace("scanned |-> 0", "scanned |-> 1"),
    base.replace("oldOwned |-> {}", 'oldOwned |-> {"j1"}'),
    base.replace('"a b"', '"ab"'),
  ];
  const states = [base, ...variants].map((raw) => view(raw).raw);
  assert.equal(new Set(states).size, states.length);
  assert.equal(view(base).raw, view(base.replaceAll(" |-> ", "  |->  ")).raw);
});

test("missing or truncated raw records fail closed", () => {
  assert.throws(() => view("[s |-> [up |-> TRUE]"), /truncated raw/);
  assert.throws(() => view("FALSE"), /raw state/);
});
