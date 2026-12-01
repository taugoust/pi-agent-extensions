import assert from "node:assert/strict";
import { AGENTSH_DETACHED_CONTROL_TOKEN_HEADER, detachedOperatorHeaders } from "./operator-auth.js";

assert.deepEqual(detachedOperatorHeaders(" token "), {
  [AGENTSH_DETACHED_CONTROL_TOKEN_HEADER]: "token",
});
assert.deepEqual(detachedOperatorHeaders(""), {});
assert.deepEqual(detachedOperatorHeaders("  "), {});
