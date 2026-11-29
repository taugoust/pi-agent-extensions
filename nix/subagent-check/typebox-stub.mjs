import { Type as base } from "@earendil-works/pi-ai";
// Narrow schema double: the pi-ai builders plus those only subagent/index.ts uses.
export const Type = {
  ...base,
  Number: (options = {}) => ({ type: "number", ...options }),
  Null: (options = {}) => ({ type: "null", ...options }),
  Unknown: (options = {}) => ({ ...options }),
  Record: (_key, value, options = {}) => ({
    type: "object",
    additionalProperties: value,
    ...options,
  }),
};
