export type SubagentPermissionRequest = {
  subagentId: string;
  label: string;
  task: string;
  toolCallId: string;
  command: string;
  cwd: string;
};

export type SubagentPermissionResult = {
  allowed: boolean;
  reason: string;
};
