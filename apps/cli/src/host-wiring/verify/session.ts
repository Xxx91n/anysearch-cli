// 会话层：把该宿主的录制载荷喂给当前产品的 hook bin，六件事都得对：
// 退出码 0、stdout 没被截断、能解析成对象、信封字段齐、stderr 没有适配器报错行。
// 只断退出码 0 就是 context-mode 那次假绿：hook 空 stdout 退 0，宿主当没发生。
import { existsSync } from "node:fs";
import { errorText } from "../../error-text.js";
import { HOOK_ERROR_PREFIX } from "@anysearch-cli/kernel/hook-error-prefix";
import {
  ChildProbe,
  OUTPUT_LIMIT,
  stderrSuffix,
  type ProbeOutcome,
  type ProbeOutput,
  type VerifySpawn,
} from "./child.js";
import { isRecord } from "../../type-guards.js";
import type { SessionPayload } from "./payloads.js";

// 适配器 fail-open 时只往 stderr 写这一种行；前缀跟插件共用一份常量，
// 带 decode / json.parse 的宽词会把正常告警误判成红，别加回来。

export interface SessionProbeOptions {
  payload: SessionPayload;
  spawn: VerifySpawn;
  /** 产品的 hook bin 绝对路径。 */
  bin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGraceMs: number;
}

function evaluate(options: SessionProbeOptions, output: ProbeOutput, code: number | null, signal: NodeJS.Signals | null): ProbeOutcome {
  const payload = options.payload;
  if (code !== 0) {
    return {
      state: "failed",
      detail: `退出码 ${String(code)}${signal ? `（signal=${signal}）` : ""}${stderrSuffix(output)}`,
    };
  }
  const text = output.stdout.trim();
  if (!text) {
    return { state: "failed", detail: `stdout 是空的（退出码 0）${stderrSuffix(output)}` };
  }
  if (output.stdoutTruncated) {
    return {
      state: "failed",
      detail: `stdout 超过 ${OUTPUT_LIMIT} 个字符被截断，没法当完整 JSON 解析${stderrSuffix(output)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      state: "failed",
      detail: `stdout 不是 JSON：${errorText(error)}；原文：${text.slice(0, 500)}${stderrSuffix(output)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { state: "failed", detail: `stdout 解析出来不是对象：${text.slice(0, 500)}${stderrSuffix(output)}` };
  }
  const envelopeProblem = payload.checkEnvelope(parsed);
  if (envelopeProblem) {
    return {
      state: "failed",
      detail: `${payload.host} 信封不对：${envelopeProblem}；stdout：${text.slice(0, 1_000)}${stderrSuffix(output)}`,
    };
  }
  const failureLine = output.stderr.split(/\r?\n/).find((line) => line.startsWith(HOOK_ERROR_PREFIX));
  if (failureLine) {
    return { state: "failed", detail: `stderr 有适配器报错行：${failureLine.trim()}` };
  }
  if (output.stderrTruncated) {
    return {
      state: "failed",
      detail: `stderr 超过 ${OUTPUT_LIMIT} 个字符被截断，没法确认后面没有适配器报错行${stderrSuffix(output)}`,
    };
  }
  return {
    state: "ok",
    detail: `${payload.host} 适配器认得出，信封字段齐`,
    provenance: payload.provenance,
  };
}

/** 喂一次录制载荷，按六件事给结论。 */
export function probeSession(options: SessionProbeOptions): Promise<ProbeOutcome> {
  if (!existsSync(options.bin)) {
    return Promise.resolve({
      state: "failed",
      detail: `找不到当前产品的 hook bin：${options.bin}`,
    });
  }

  try {
    options.payload.prepare?.(options.cwd);
  } catch (error) {
    return Promise.resolve({ state: "failed", detail: `准备探针现场失败：${errorText(error)}` });
  }

  let probe: ChildProbe;
  try {
    const child = options.spawn(process.execPath, [options.bin, ...options.payload.argv], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    probe = new ChildProbe(child, {
      timeoutMs: options.timeoutMs,
      killGraceMs: options.killGraceMs,
      onTimeout: (output) => ({
        state: "failed",
        detail: `喂 ${options.bin} 后 ${options.timeoutMs}ms 内没有退出${stderrSuffix(output)}`,
      }),
      onClose: (code, signal, output) => evaluate(options, output, code, signal),
    });
  } catch (error) {
    return Promise.resolve({ state: "failed", detail: `起 ${options.bin} 失败：${errorText(error)}` });
  }

  probe.end(JSON.stringify(options.payload.stdin(options.cwd)));
  return probe.done;
}
