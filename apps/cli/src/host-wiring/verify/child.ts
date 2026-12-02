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

export interface KillLadder {
  /** 子进程已 close：撤掉还没触发的 SIGKILL / 硬上限。 */
  cancel(): void;
}

/**
 * Design: 结论先定、进程后收。这里只负责收拾进程——SIGTERM，宽限后
 * SIGKILL，再给一个硬上限免得 CLI 挂死；调用方不能把「我发了信号」当成
 * 探针通过。
 */
export function startKillLadder(child: VerifyChild, killGraceMs: number, onHardCap: () => void): KillLadder {
  const killTimer = setTimeout(() => {
    try { child.kill("SIGKILL"); } catch { /* 硬上限仍会给结论 */ }
  }, killGraceMs);
  const hardTimer = setTimeout(onHardCap, killGraceMs * 3);
  try { child.kill("SIGTERM"); } catch { /* 同上 */ }
  return {
    cancel() {
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
    },
  };
}
