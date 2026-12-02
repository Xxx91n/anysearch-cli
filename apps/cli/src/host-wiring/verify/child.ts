// 子进程的窄接口：探针只用到 stdin/stdout/stderr、kill 和 close，测试可以
// 整只换掉，不必真起 Node。写法照 skill-store.ts 的 StatusProbeChild。
//
// ChildProbe 收掉两个探针共用的那套收尾：收集输出、结论先定、SIGTERM →
// SIGKILL → 硬上限、stdin 异步 error 记成 failed。各探针只留自己的判定。
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { CheckState } from "../journal.js";
import { errorText } from "../../error-text.js";

export interface ProbeOutcome {
  state: CheckState;
  detail: string;
  provenance?: string;
}

export interface ProbeOutput {
  stdout: string;
  stderr: string;
  /** 超过 OUTPUT_LIMIT：内容已经少了一截，别再当完整 JSON 解析。 */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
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

/** hook 层默认 5 秒，与写进宿主配置的 hook timeout 同值。 */
export const DEFAULT_SESSION_TIMEOUT_MS = 5_000;
/** MCP 进程层默认 60 秒，与 hosts.ts 里 MCP 注册的 startup_timeout_sec 同值。 */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;
/** SIGTERM 之后等这么久再 SIGKILL。 */
export const DEFAULT_KILL_GRACE_MS = 500;
/** SIGKILL 之后最多再等几个宽限期，防止 CLI 被一个收不掉的子进程挂住。 */
const KILL_HARD_CAP_FACTOR = 3;
/** 单边输出留这么多字；journal 里不塞整段日志。 */
export const OUTPUT_LIMIT = 32 * 1024;

/** 失败结论里那半句 stderr；空也要写出来，别让人以为没看。 */
export function stderrSuffix(output: ProbeOutput): string {
  const text = output.stderr.trim();
  const cut = output.stderrTruncated ? "（超过上限，已截断）" : "";
  return text ? `；stderr${cut}：\n${text}` : "；stderr：<空>";
}

interface KillLadder {
  /** 子进程已 close：撤掉还没触发的 SIGKILL / 硬上限。 */
  cancel(): void;
}

/**
 * Design: 结论先定、进程后收。这里只负责收拾进程——SIGTERM，宽限后
 * SIGKILL，再给一个硬上限免得 CLI 挂死；调用方不能把「我发了信号」当成
 * 探针通过。
 *
 * skill-store.ts 的 isDirty 也有一小段 SIGTERM→SIGKILL，但它只回一个
 * boolean、看到第一行就主动收，和这里的「等结论 / 输出上限 / 硬上限翻案」
 * 不是一套契约；硬并过来会把 host-wiring 的类型拖进安装流程，先留两套。
 */
function startKillLadder(child: VerifyChild, killGraceMs: number, onHardCap: () => void): KillLadder {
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
  private stdoutTruncated = false;
  private stderrTruncated = false;
  private ladder: KillLadder | undefined;
  private timeoutTimer: NodeJS.Timeout | undefined;

  constructor(child: VerifyChild, options: ChildProbeOptions) {
    this.child = child;
    this.options = options;
    // ES2022 libs (apps/cli) have no Promise.withResolvers; keep the executor form.
    this.done = new Promise<ProbeOutcome>((resolve) => { this.resolveDone = resolve; });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      const next = this.stdoutText + String(chunk);
      if (next.length > OUTPUT_LIMIT) this.stdoutTruncated = true;
      this.stdoutText = next.slice(0, OUTPUT_LIMIT);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string | Buffer) => {
      const next = this.stderrText + String(chunk);
      if (next.length > OUTPUT_LIMIT) this.stderrTruncated = true;
      this.stderrText = next.slice(0, OUTPUT_LIMIT);
    });

    // 异步 EPIPE 没人接会直接把 CLI 弄崩；这是探针最该抓的坏安装场景之一。
    child.stdin.on("error", (error) => {
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorText(error)}` });
    });
    child.on("error", (error) => {
      this.conclude({ state: "failed", detail: `起子进程失败：${errorText(error)}` });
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
    return {
      stdout: this.stdoutText,
      stderr: this.stderrText,
      stdoutTruncated: this.stdoutTruncated,
      stderrTruncated: this.stderrTruncated,
    };
  }

  stderrSuffix(): string {
    return stderrSuffix(this.output());
  }

  /** 结论先定；重复调用忽略（close 之后的迟到 EPIPE 也不再起一次收尾）。 */
  conclude(result: ProbeOutcome): void {
    if (this.outcome || this.settled) return;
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
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorText(error)}` });
    }
  }

  end(chunk?: string): void {
    try {
      this.child.stdin.end(chunk);
    } catch (error) {
      this.conclude({ state: "failed", detail: `写 stdin 失败：${errorText(error)}` });
    }
  }

  private finish(result: ProbeOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.outcome = result;
    clearTimeout(this.timeoutTimer);
    this.ladder?.cancel();
    this.child.stdout.removeAllListeners("data");
    this.child.stderr.removeAllListeners("data");
    this.child.stdout.pause();
    this.child.stderr.pause();
    this.resolveDone(result);
  }
}
