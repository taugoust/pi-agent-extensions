import { Type } from "@sinclair/typebox";

export const JobParameters = Type.Object({
  action: Type.String({
    pattern:
      "^(start|adopt|list|status|output|yield|signal|cancel|reap|" +
      "watch|watches|events|ack|unwatch)$",
  }),
  command: Type.Optional(
    Type.String({
      description:
        "Shell command for start. stdout and stderr are captured in full, " +
        "so run it unfiltered (no | tail, | grep or | sort) and read the result with " +
        "action=output.",
    }),
  ),
  name: Type.Optional(Type.String({ maxLength: 80 })),
  job_id: Type.Optional(
    Type.String({
      pattern: "^job-[0-9a-f]{24}$",
      description:
        "Owned job ID. Optional for yield: omit to snapshot this agent's jobs. Unknown or " +
        "unowned IDs fail.",
    }),
  ),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  signal: Type.Optional(Type.String({ pattern: "^(SIGINT|SIGTERM)$" })),
  pid: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Existing process to observe (adopt only. No control authority is acquired).",
    }),
  ),
  pane_id: Type.Optional(
    Type.String({
      pattern: "^%[0-9]+$",
      description: "adopt only: exact existing tmux pane ID. No input or restart is sent.",
    }),
  ),
  tmux_socket: Type.Optional(
    Type.String({
      maxLength: 4096,
      description:
        "adopt pane: explicit same-user socket. Defaults to current/default tmux server.",
    }),
  ),
  log_path: Type.Optional(
    Type.String({
      description: "Existing output log for read-only adoption or a persistent watch.",
    }),
  ),
  watch_id: Type.Optional(Type.String({ pattern: "^watch-[0-9a-f]{24}$" })),
  patterns: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ maxLength: 64 }),
        match: Type.String({ maxLength: 256 }),
      }),
      { minItems: 1, maxItems: 16 },
    ),
  ),
  from: Type.Optional(
    Type.String({
      pattern: "^(start|end)$",
      description:
        "watch: start reading the log from its start or end. output: take lines from the start " +
        "or end (default end).",
    }),
  ),
  match: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      description: "output only: keep only lines containing this text.",
    }),
  ),
  poll_ms: Type.Optional(Type.Integer({ minimum: 250, maximum: 60000 })),
  watch_timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 604800000 })),
  after_sequence: Type.Optional(Type.Integer({ minimum: 0 })),
  through_sequence: Type.Optional(Type.Integer({ minimum: 0 })),
});
