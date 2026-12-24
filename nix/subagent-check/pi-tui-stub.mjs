// Narrow render double for loading subagent/index.ts without the real TUI package.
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
export function truncateToWidth(text, width) {
  const value = String(text ?? "");
  return width > 0 && value.length > width ? value.slice(0, width) : value;
}
