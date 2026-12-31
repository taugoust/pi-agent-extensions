import assert from "node:assert/strict";
import test from "node:test";
import { canonicalSubagentName, validateSubagentDisplayName } from "./tui-names.ts";

test("a name cut to four words never ends on a connective", () => {
  // Goal coordinators are named from their objective.
  assert.equal(
    canonicalSubagentName("Make terminal pi the same Pi as pi-unsafe (same extensions)"),
    "Make terminal pi",
  );
  assert.equal(canonicalSubagentName("Finish 1127 move the bridge"), "Finish 1127 move");
  assert.equal(validateSubagentDisplayName("Make Paseo look and feel native"), "Make Paseo look");
  // Names that already end on a content word stay as they are.
  assert.equal(validateSubagentDisplayName("Fix stuck worker wakes"), "Fix stuck worker wakes");
  assert.equal(canonicalSubagentName("Review the PR"), "Review the PR");
  // A single word is kept even when it is a connective.
  assert.equal(validateSubagentDisplayName("The"), "The");
});
