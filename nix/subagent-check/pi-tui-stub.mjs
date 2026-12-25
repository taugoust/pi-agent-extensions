import { stripVTControlCharacters } from "node:util";

// Narrow render double for loading subagent/index.ts without the real TUI package.
export const stripTerminalSequences = stripVTControlCharacters;
export class Container {
  constructor() {
    this.children = [];
  }
  addChild(child) {
    this.children.push(child);
  }
  render(width) {
    return this.children.flatMap((child) => (child.render ? child.render(width) : []));
  }
}
export class Spacer {
  constructor(lines = 1) {
    this.lines = lines;
  }
  render() {
    return Array(this.lines).fill("");
  }
}
export class Text {
  constructor(text) {
    this.text = text;
  }
  render() {
    return String(this.text || "").split("\n");
  }
}
export class Markdown extends Text {}

// Questionnaire integration uses its headless adapter, never these TUI methods.
// Export them so loading the real questionnaire does not require the live SDK.
export class Editor {
  constructor() {
    throw new Error("Interactive editor is unavailable in the headless test double");
  }
}
export const Key = {};
export function matchesKey() {
  throw new Error("Interactive keys are unavailable in the headless test double");
}
export function truncateToWidth() {
  throw new Error("Interactive truncation is unavailable in the headless test double");
}
