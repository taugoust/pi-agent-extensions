import { homedir } from "node:os";
import type { ParsedSession } from "./parser";

export function createYielder(budgetMs = 8): { due(): boolean; yield(): Promise<void> } {
  let last = performance.now();
  return {
    due: () => performance.now() - last >= budgetMs,
    async yield() {
      await new Promise<void>((resolve) => setImmediate(resolve));
      last = performance.now();
    },
  };
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function slugToProject(slug: string): string {
  if (!slug.startsWith("--") || !slug.endsWith("--")) return slug;
  return slug.slice(2, -2).replace(/-/g, "/");
}

export function formatRelativeDate(iso: string): string {
  const elapsed = Date.now() - new Date(iso).getTime();
  if (elapsed < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "1d ago";
  if (days < 7) return `${days}d ago`;
  if (days < 14) return "last week";
  if (days < 35) return `${Math.floor(days / 7)}w ago`;
  return `${Math.max(1, Math.floor(days / 30))}mo ago`;
}

export function pathToSlug(cwd: string): string {
  const home = homedir();
  const relative = cwd.startsWith(home) ? cwd.slice(home.length + 1) : cwd;
  return relative.replace(/\//g, "-");
}

export function buildSummary(session: ParsedSession): string {
  const lines = [
    `**${session.name || truncate(session.firstUserMessage, 80)}** ` +
      `(${session.startedAt.split("T")[0]})`,
    `Project: ${slugToProject(session.projectSlug)} | CWD: ${session.cwd}`,
    `Messages: ${session.userMessageCount} user, ${session.assistantMessageCount} assistant`,
  ];
  if (session.models.length) lines.push(`Models: ${session.models.join(", ")}`);
  if (session.toolCalls.length) {
    const tools = session.toolCalls.slice(0, 5).map((tool) => `${tool.name}(${tool.count})`);
    lines.push(`Tools: ${tools.join(", ")}`);
  }
  if (session.filesModified.length) {
    lines.push(`Modified: ${session.filesModified.slice(0, 10).join(", ")}`);
  }
  if (session.compactionSummaries.length) {
    lines.push("\nCompaction summaries:");
    for (const summary of session.compactionSummaries) lines.push(truncate(summary, 500));
  }
  if (session.archived) lines.push("(archived)");
  return lines.join("\n");
}
