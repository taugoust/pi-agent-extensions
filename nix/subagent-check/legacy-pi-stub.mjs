// subagent/index.ts still imports these through the legacy package name.
export { getAgentDir } from "@earendil-works/pi-coding-agent";
export function getMarkdownTheme() {
  return {};
}
export class SessionManager {
  static open() {
    throw new Error("Retained sessions are unavailable in this test double");
  }
}
export function createBashTool() {
  return {
    name: "bash",
    label: "bash",
    description: "test bash",
    parameters: {},
    async execute(_id, params) {
      return {
        content: [{ type: "text", text: "built-in:" + params.command }],
        details: {},
        isError: false,
      };
    },
  };
}
