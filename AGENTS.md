# Project Context for Claude

This is **pi-agent-extensions** — a collection of [pi](https://github.com/mariozechner/pi) coding
agent extensions.

## Quick Reference

- **What**: TypeScript extensions for the pi coding agent
- **Where**: `~/.pi/agent/extensions/` (global auto-discovery)
- **How**: Each `.ts` file exports a default function receiving `ExtensionAPI`

## Current Extensions

| File                  | Description                                                              |
| --------------------- | ------------------------------------------------------------------------ |
| `fetch/`              | HTTP request tool — fetches URLs, downloads files, shows curl equivalent |
| `questionnaire/`      | Multi-question tool for LLM-driven user input                            |
| `sandbox/`            | AgentSH approval relay UI — prompts for AgentSH-owned pending approvals  |
| `slow-mode/`          | Review gate for write/edit tool calls — toggle with `/slowmode`          |
| `subagent-finalizer/` | Urgently steers >90%-context subagents to return before compaction       |

## Before Implementation

1. Follow patterns established in existing extensions (see `direnv.ts`)
2. Update `README.md` when adding new extensions

## User-Facing Text

Use short, plain sentences without semicolons, colons, or em dashes. Tests should not assert on
exact message wording.

## Formatting

- Run `nix fmt` before committing. Lines stay within 100 characters, and the `format` check fails on
  longer lines that the formatters can't wrap.
- Run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once per clone so blame skips
  formatting-only commits.

## Key Patterns

- Always check `ctx.hasUI` before UI calls
- Use status bar for ongoing state, notifications for one-time events
- Serialise concurrent access to shared resources
- Implement timeouts for external processes
- Handle errors gracefully — never throw from event handlers

## Issue Tracking

- Track open work as GitHub issues (`gh issue`), not as files in the repository.
- Reference the fixing commit or PR when closing an issue.
- Keep implementation plans out of issues unless explicitly requested. Local/planning notes belong
  under ignored plan paths such as `plans/` or `issues/plans/`.
