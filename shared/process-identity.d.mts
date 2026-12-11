export type ProcessIdentityEnvironment = {
  hostname: string;
  machineId: string;
  bootId: string;
  pidNamespace: string;
};

export type ProcessIdentityOptions = {
  platform?: NodeJS.Platform | string;
  execFileSync?: (
    command: string,
    args: string[],
    options: Record<string, unknown>,
  ) => string | Buffer;
  execFileAsync?: (
    command: string,
    args: string[],
    options: Record<string, unknown>,
  ) => Promise<{ stdout: string | Buffer }>;
  readFile?: (path: string, encoding: string) => Promise<string | Buffer>;
  readFileSync?: (path: string, encoding: string) => string | Buffer;
  readlinkSync?: (path: string) => string | Buffer;
  hostname?: () => string;
  env?: NodeJS.ProcessEnv;
};

/** Async process identity for callers that use asynchronous process readers. */
export function readProcessIdentityAsync(
  pid: number,
  options?: ProcessIdentityOptions,
): Promise<{ startToken: string; state?: string }>;

export function processGroupIdAsync(pid: number, options?: ProcessIdentityOptions): Promise<number>;

export function processStartTokenAsync(
  pid: number,
  options?: ProcessIdentityOptions,
): Promise<string>;

/** Process birth identity and, where available, its kernel state. */
export function readProcessIdentity(
  pid: number,
  options?: ProcessIdentityOptions,
): { startToken: string; state?: string };

/** Returns a platform-tagged process birth token or throws when identity is unavailable. */
export function processStartToken(pid: number, options?: ProcessIdentityOptions): string;

/** True only when both persisted values use a recognized, comparable token family. */
export function sameProcessStartTokenFamily(left: string, right: string): boolean;

/** Missing host or boot evidence is returned empty so callers can fail closed. */
export function processIdentityEnvironment(
  options?: ProcessIdentityOptions,
): ProcessIdentityEnvironment;
