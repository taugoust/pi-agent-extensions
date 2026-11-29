# Named subagent profiles

Profiles select reusable instructions, a role model/thinking level, and an optional tool allowlist.
They use the existing single, parallel and chain backends; they do not introduce another runner or
orchestration system.

## Use a profile

```json
{"operation":"profiles"}

{
  "agent": "scout",
  "task": "Locate the account-switching entry points without editing files",
  "acceptance": ["Report exact paths and the relevant control flow"]
}

{
  "agent": "reviewer",
  "task": "Review the current diff",
  "acceptance": ["Report concrete findings with file/line evidence, or explicitly report none"],
  "background": true
}

{
  "tasks": [
    {
      "agent": "scout",
      "task": "Inspect the parser",
      "acceptance": ["Identify parsing boundaries"]
    },
    {
      "agent": "oracle",
      "task": "Assess the proposed trust policy",
      "acceptance": ["Identify material risks and a safe recommendation"]
    }
  ]
}

{
  "chain": [
    {
      "agent": "scout",
      "task": "Locate the implementation seam",
      "acceptance": ["Return exact paths"]
    },
    {
      "agent": "reviewer",
      "task": "Review this seam: {previous}",
      "acceptance": ["Report correctness and security risks"]
    }
  ]
}
```

`agent` selects a profile. `name` remains an independent tmux/display label; setting `name: "scout"`
alone does not select the scout profile. Each task still needs concrete `acceptance`; profile
instructions never substitute for it. For groups, select `agent` on each item, not on the root.

| Builtin       | Purpose                                                             | Business tools                                 | Thinking |
| ------------- | ------------------------------------------------------------------- | ---------------------------------------------- | -------- |
| `coordinator` | Coordinates a goal and reviews delegated work (model `gpt-6.1-sol`) | runtime defaults                               | high     |
| `scout`       | Focused codebase reconnaissance, no edits                           | read, bash, background_job, fetch              | low      |
| `worker`      | Narrow implementation and validation                                | read, bash, edit, write, background_job, fetch | high     |
| `reviewer`    | Independent review, no edits                                        | read, bash, background_job, fetch              | high     |
| `oracle`      | Advisory challenge of decisions and assumptions, no edits           | read, bash, background_job, fetch              | high     |

Every builtin can run background jobs and fetch pages. Only the worker gets `edit` and `write`.
Leaving those out is a signal of intent, not a sandbox, since `bash` can already change files.

Implementers keep the existing subagent role default (the `cheap` tier, plain launches use low
thinking and `worker` uses high). The named `coordinator` defaults to `expensive:high`, including
dedicated Work → Goals launches through the existing single-child executor. Dedicated Resume retains
the recorded model, instructions and tool ceiling instead of rediscovering the profile. Custom
coordinator definitions can override the role default; they grant no extra authority. The top-level
startup model belongs to Pi settings, not this extension. Explicit model selections and resumed
sessions take precedence over startup defaults. Their instructions are adapted from
`nicobailon/pi-subagents` at `3ce6185a`; see `THIRD_PARTY.md` and `subagent/agents/LICENSE`.

## Custom definitions and precedence

Create a Markdown file, for example `~/.pi/agent/agents/security-review.md`:

```markdown
---
name: security-review
description: Focused security review of an assigned change
model: gpt-6-luna
thinking: high
tools:
  - read
  - bash
---

Review the assigned diff for concrete security defects. Do not edit files. Return findings with
evidence and explain any uncertainty.
```

The supported frontmatter fields are exactly `name`, `description`, `model`, `thinking`, `tools`,
and the trusted booleans `cleanupWorktreesOnReap` and `automaticWorktrees`; the body is the profile
instruction text. Omit the policy to default it to false. The bundled `coordinator` opts in with
`cleanupWorktreesOnReap: true`; other builtins default to false. Set it explicitly to `true` or
`false` in a trusted profile to opt in or out. `automaticWorktrees` controls isolation defaults for
launches made **by** that profile's worker; the bundled coordinator enables it, and other profiles
default off. It does not isolate the selected child/coordinator launch itself or depend on Goals.
Per-launch/item `worktree: true | false | {changes?,base?}` controls the actual launch. See
[automatic worktrees and parent cleanup](automatic-subagent-worktrees.md) for reuse, ownership and
retention boundaries. Both booleans are trusted profile metadata, not launch inputs the model can
set. Name, description and a nonempty body are required. Comma-separated tools and simple YAML block
lists are supported. An empty `tools:` means no business tools on native workers; omission preserves
the backend's existing defaults. AgentSH's current protocol cannot distinguish an empty list from
inherited defaults, so zero-tool profile launches fail before AgentSH dispatch instead of widening
access. Unsupported YAML or fields such as skills, extensions, runners, memory, output files and
acceptance defaults fail clearly instead of silently acquiring partial semantics.

Lowest to highest priority:

1. Bundled `subagent/agents/*.md`.
2. User `$PI_CODING_AGENT_DIR/agents/**/*.md` (normally `~/.pi/agent/agents`).
3. Trusted project `<parent cwd>/.pi/agents/**/*.md`.

A higher layer replaces a same-named lower-layer definition. Duplicate parsed names within one layer
are errors. Names are case-sensitive. `.chain.md` files are not profiles. Discovery is bounded;
child symlink directories are not recursively followed, and project definitions may not escape their
trusted project through symlinks. Trusted user profile files may be symlinks, including Nix-managed
files.

`agentScope` may be `user`, `project`, or `both` (default). `user` includes builtins and user
definitions. `project` includes only project definitions and requires Pi's project trust; `both`
ignores project definitions when Pi does not trust the project. Trust comes from Pi, never a
model-supplied flag. The parent cwd is the discovery anchor even if a task specifies another
execution cwd. A group may set a common `agentScope`, with per-item scope overriding it.
`operation: "profiles"` accepts only optional `agentScope`.

Definitions are read on new launches and catalogue requests. Plain launches without `agent` do not
read profile files, so a broken custom profile does not disable ordinary delegation.

## Overrides, routing and retention

- Explicit launch `model` overrides the profile's model. Otherwise the profile model wins over the
  existing subagent role default. A `:thinking` suffix wins over profile `thinking`; profile
  thinking applies when the chosen selector lacks a suffix. Existing configured thinking applies
  when neither supplies one.
- Provider-qualified legacy selectors remain readable, but provider and selected account always
  follow the owning session. Profiles cannot switch auth providers, select a different account,
  route through an unavailable model or silently fall back.
- Explicit `systemPrompt` is appended after the profile's instructions, subject to the existing 64
  KiB bound. Runtime authorization/worker policy remains in force.
- Explicit launch `tools` can narrow a profile allowlist, never widen it.
- Profiles can list core and extension tools, such as `background_job` and `fetch`. The tool must
  already be loaded in the worker. Listing it doesn't load its extension or MCP provider. Internal
  reporting tools are always added.
- Headless foreground workers have no tmux pane. They drop `background_job` and `subagent` when
  those come from the profile, and refuse the launch when the call asks for them explicitly.
- The guarded native proxy still only accepts its own core tools and the supervised job proxy, not
  arbitrary extension tools.
- Resolved model/thinking, instructions, tools, cwd, acceptance, and the trusted
  `cleanupWorktreesOnReap`/`automaticWorktrees` policies flow through the existing backend contract
  and retained-task storage. Editing a profile affects new launches, not running tasks or resume.
  The policy remains pinned on resume/reload; retained tasks/manifests predating it default to
  false. Resume accepts only `task_id`, optional `message` and `compact`, not a new `agent` or other
  launch override.

**A profile is not an OS sandbox or an approval grant.** In particular, Bash remains a shell tool:
non-editing roles rely on their instructions plus existing authorization/containment, not on a
read-only shell implementation. AgentSH, guarded native limits, and project trust stay
authoritative. Profiles do not add skill/extension inheritance, external CLI runners, persistent
agent memory, profile management commands or scripted workflows.
