// 子进程的窄接口：探针只用到 stdin/stdout/stderr、kill 和 close，测试可以
// 整只换掉，不必真起 Node。写法照 skill-store.ts 的 StatusProbeChild。
//
// ChildProbe 收掉两个探针共用的那套收尾：收集输出、结论先定、SIGTERM →
// SIGKILL → 硬上限、stdin 异步 error 记成 failed。各探针只留自己的判定。
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { CheckState } from "../journal.js";

export type { CheckState };

export interface ProbeOutcome {
  state: CheckState;
  detail: string;
  provenance?: string;
}

export interface ProbeOutput {
  stdout: string;
  stderr: string;
}

export interface VerifyChild {
  stdin: {
    write(chunk: string): boolean;
    end(chunk?: string): void;
    on(event: "error", listener: (error: Error) => void): unknown;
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
/** SIGKILL 之后最多再等几个宽限期，防止 CLI 被一个收不掉的子进程挂住。 */
const KILL_HARD_CAP_FACTOR = 3;
/** 单边输出留这么多字；journal 里不塞整段日志。 */
const OUTPUT_LIMIT = 32 * 1024;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 失败结论里那半句 stderr；空也要写出来，别让人以为没看。 */
export function stderrSuffix(output: ProbeOutput): string {
  const text = output.stderr.trim();
  return text ? `；stderr：\n${text}` : "；stderr：<空>";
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
  const hardTimer = setTimeout(onHardCap, killGraceMs * KILL_HARD_CAP_FACTOR);
  try { child.kill("SIGTERM"); } catch { /* 同上 */ }
  return {
    cancel() {
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
    },
  };
}

export interface ChildProbeOptions {
  timeoutMs: number;
  killGraceMs: number;
  /** 到点还没结果时给什么结论。 */
  onTimeout: (output: ProbeOutput) => ProbeOutcome;
  /** 子进程自己退出时给什么结论；已经定过结论就不问它。 */
  onClose: (code: number | null, signal: NodeJS.Signals | null, output: ProbeOutput) => ProbeOutcome;
  /** SIGKILL 后还不 close，要不要翻案（进程层会把已定的 ok 改成 failed）。 */
  onHardCap?: (outcome: ProbeOutcome) => ProbeOutcome;
}

/**
 * 一次子进程探针的公共收尾。协议判定留在各探针里；这里只管输出、超时和清理。
 */
export class ChildProbe {
  readonly child: VerifyChild;
  readonly done: Promise<ProbeOutcome>;

  private readonly options: ChildProbeOptions;
  private resolveDone!: (outcome: ProbeOutcome) => void;
  private outcome: ProbeOutcome | undefined;
  private settled = false;
  private stdoutText = "";
  private stderrText = "";
  private ladder: KillLadder | undefined;
  private timeoutTimer: NodeJS.Timeout | undefined;

  constructor(child: VerifyChild, options: ChildProbeOptions) {
    this.child = child;
    this.options = options;
    // ES2022 libs (apps/cli) have no Promise.withResolvers; keep the executor form.
    this.done = new Promise<ProbeOutcome>((resolve) => { this.resolveDone = resolve; });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      if (this.stdoutText.length < OUTPUT_LIMIT) {
        this.stdoutText = (this.stdoutText + String(chunk)).slice(0, OUTPUT_LIMIT);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string | Buffer) => {
      if (this.stderrText.length < OUTPUT_LIMIT) {
        this.stderrText = (this.stderrText + String(chunk)).slice(0, OUTPUT_LIMIT);
      }
    });

    // 异步 EPIPE 没人接会直接把 CLI 弄崩；这是探针最该抓的坏安装场景之一。
    child.stdin.on("error", (error) => {
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorMessage(error)}` });
    });
    child.on("error", (error) => {
      this.conclude({ state: "failed", detail: `起子进程失败：${errorMessage(error)}` });
    });
    child.on("close", (code, signal) => {
      const result = this.outcome ?? options.onClose(code, signal, this.output());
      this.finish(result);
    });

    this.timeoutTimer = setTimeout(() => {
      this.conclude(options.onTimeout(this.output()));
    }, options.timeoutMs);
  }

  output(): ProbeOutput {
    return { stdout: this.stdoutText, stderr: this.stderrText };
  }

  stderrSuffix(): string {
    return stderrSuffix(this.output());
  }

  /** 结论先定；重复调用忽略。 */
  conclude(result: ProbeOutcome): void {
    if (this.outcome) return;
    this.outcome = result;
    clearTimeout(this.timeoutTimer);
    this.ladder = startKillLadder(this.child, this.options.killGraceMs, () => {
      const current = this.outcome ?? result;
      this.finish(this.options.onHardCap ? this.options.onHardCap(current) : current);
    });
  }

  write(chunk: string): void {
    try {
      this.child.stdin.write(chunk);
    } catch (error) {
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorMessage(error)}` });
    }
  }

  end(chunk?: string): void {
    try {
      this.child.stdin.end(chunk);
    } catch (error) {
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorMessage(error)}` });
    }
  }

  private finish(result: ProbeOutcome): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timeoutTimer);
    this.ladder?.cancel();
    this.child.stdout.removeAllListeners("data");
    this.child.stderr.removeAllListeners("data");
    this.child.stdout.pause();
    this.child.stderr.pause();
    this.resolveDone(result);
  }
}
