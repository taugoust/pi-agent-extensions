// #680: tmux can print nothing for the split. The pane is then found by its launch nonce.
import assert from "node:assert/strict";
import { launchIdentityForNonce } from "./tmux.js";

const nonce = "a".repeat(64);
const listing = [
  "@1|%1|100|zsh",
  `@2|%7|4242|PASEO_BACKGROUND_JOB_LAUNCH=L2pvYg.${nonce} node runner.mjs`,
  `@3|%9|5151|PASEO_BACKGROUND_JOB_LAUNCH=L2pvYg.${"b".repeat(64)} node runner.mjs`,
].join("\n");
assert.equal(launchIdentityForNonce(listing, nonce), "@2|%7|4242");
assert.equal(launchIdentityForNonce(listing, "c".repeat(64)), undefined, "no pane, no identity");
assert.equal(
  launchIdentityForNonce(`${listing}\n@4|%8|1|x.${nonce} y`, nonce),
  undefined,
  "two panes with one nonce are refused",
);
console.log("launch-nonce: ok");
