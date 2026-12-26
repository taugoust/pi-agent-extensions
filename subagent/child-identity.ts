import { randomBytes } from "node:crypto";

export const SUBAGENT_CHILD_ID_PATTERN = /^subagent-child-[0-9a-f]{24}$/;
export const TASK_ID_PATTERN = /^subagent-task-[0-9a-f]{24}$/;
export const MAX_SUBAGENT_CONTROL_MESSAGE_BYTES = 64 * 1024;
export type SubagentControlMode = "steer" | "follow_up" | "interrupt";

export type SubagentChildIdentity = {
  childId: string;
  taskId?: string;
  child: number;
  label: string;
  task?: string;
};

export const createSubagentChildId = () => `subagent-child-${randomBytes(12).toString("hex")}`;
export const createTaskId = () => `subagent-task-${randomBytes(12).toString("hex")}`;
