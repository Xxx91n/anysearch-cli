// 子进程的窄接口：探针只用到 stdin/stdout/stderr、kill 和 close，测试可以
// 整只换掉，不必真起 Node。写法照 skill-store.ts 的 StatusProbeChild。
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface VerifyChild {
  stdin: {
    write(chunk: string): boolean;
    end(chunk?: string): void;
  };
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type VerifySpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"]; windowsHide: true },
) => VerifyChild;

/** 真实子进程；测试从 io.spawn 换掉它。 */
export const defaultVerifySpawn: VerifySpawn = (command, args, options) =>
  spawn(command, args, options) as unknown as VerifyChild;

/** 默认 5 秒，与写进宿主配置的 hook timeout 同值。 */
export const DEFAULT_VERIFY_TIMEOUT_MS = 5_000;
/** SIGTERM 之后等这么久再 SIGKILL。 */
export const DEFAULT_KILL_GRACE_MS = 500;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
