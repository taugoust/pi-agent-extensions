export type CommandAuthority = {
  active: boolean;
  consume(toolCallId: string, command: string, cwd: string): boolean;
  authorize(
    toolCallId: string,
    command: string,
    cwd: string,
    ownerSessionId: string,
    signal?: AbortSignal,
  ): Promise<void>;
};

export let commandAuthority: CommandAuthority | undefined;
export function installCommandAuthority(authority: CommandAuthority): void {
  commandAuthority = authority;
}

export type PermissionGateMode = { sessionId: string; enabled: boolean };
export type PermissionGateOperator = {
  status(sessionId: string): PermissionGateMode;
  applyMode(sessionId: string, enabled: boolean): PermissionGateMode;
};
export let permissionGateOperator: PermissionGateOperator | undefined;
export function installPermissionGateOperator(operator: PermissionGateOperator): void {
  permissionGateOperator = operator;
}
