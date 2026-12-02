// 会话层：把该宿主的录制载荷喂给当前产品的 hook bin，四件事都得对：
// 退出码 0、stdout 能解析成对象、信封字段齐、stderr 没有解码失败行。
// 只断退出码 0 就是 context-mode 那次假绿：hook 空 stdout 退 0，宿主当没发生。
import { existsSync } from "node:fs";
import { errorMessage, type VerifyChild, type VerifySpawn } from "./child.js";
import { isRecord } from "./guards.js";
import type { SessionPayload } from "./payloads.js";
import type { ProbeOutcome } from "./types.js";

const STDERR_LIMIT = 32 * 1024;
// 适配器自己 catch 住异常时退 0、只往 stderr 写一行；这行不能当没事。
const DECODE_FAILURE = /\[anysearch\] hook error|decode|解码|unexpected token|unexpected end of json|is not valid json|json\.parse/i;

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

/** 喂一次录制载荷，按四件事给结论。 */
export function probeSession(options: SessionProbeOptions): Promise<ProbeOutcome> {
  const payload = options.payload;
  if (!existsSync(options.bin)) {
    return Promise.resolve({
      state: "failed",
      detail: `找不到当前产品的 hook bin：${options.bin}`,
    });
  }

  let child: VerifyChild;
  try {
    child = options.spawn(process.execPath, [options.bin, ...payload.argv], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    return Promise.resolve({ state: "failed", detail: `起 ${payload.bin} 失败：${errorMessage(error)}` });
  }

  // ES2022 libs (apps/cli) have no Promise.withResolvers; keep the executor form.
  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    let outcome: ProbeOutcome | undefined;
    let stdout = "";
    let stderr = "";
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      child.stdout.pause();
      child.stderr.pause();
      resolve(outcome ?? { state: "failed", detail: "探针结束但没有任何结论" });
    };

    const stderrSuffix = () => {
      const text = stderr.trim();
      return text ? `；stderr：\n${text}` : "；stderr：<空>";
    };

    const evaluate = (code: number | null, signal: NodeJS.Signals | null): ProbeOutcome => {
      if (code !== 0) {
        return {
          state: "failed",
          detail: `退出码 ${String(code)}${signal ? `（signal=${signal}）` : ""}${stderrSuffix()}`,
        };
      }
      const text = stdout.trim();
      if (!text) {
        return { state: "failed", detail: `stdout 是空的（退出码 0）${stderrSuffix()}` };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        return {
          state: "failed",
          detail: `stdout 不是 JSON：${errorMessage(error)}；原文：${text.slice(0, 500)}${stderrSuffix()}`,
        };
      }
      if (!isRecord(parsed)) {
        return { state: "failed", detail: `stdout 解析出来不是对象：${text.slice(0, 500)}${stderrSuffix()}` };
      }
      const envelopeProblem = payload.checkEnvelope(parsed);
      if (envelopeProblem) {
        return {
          state: "failed",
          detail: `${payload.host} 信封不对：${envelopeProblem}；stdout：${text.slice(0, 1_000)}${stderrSuffix()}`,
        };
      }
      const decodeLine = stderr.split(/\r?\n/).find((line) => DECODE_FAILURE.test(line));
      if (decodeLine) {
        return { state: "failed", detail: `stderr 有解码失败行：${decodeLine.trim()}` };
      }
      return {
        state: "ok",
        detail: `${payload.host} 适配器认得出，信封字段齐（${payload.bin}）`,
        provenance: payload.provenance,
      };
    };

    // 超时的结论是「没在 5 秒内退出」，不是「我发了信号」。先定结论再收拾进程。
    const concludeTimeout = () => {
      if (outcome) return;
      outcome = {
        state: "failed",
        detail: `喂 ${payload.bin} 后 ${options.timeoutMs}ms 内没有退出${stderrSuffix()}`,
      };
      clearTimeout(timeoutTimer);
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* close/hard timer 仍会给结论 */ }
      }, options.killGraceMs);
      hardTimer = setTimeout(finish, options.killGraceMs * 3);
      try { child.kill("SIGTERM"); } catch { /* 同上 */ }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      if (stdout.length < STDERR_LIMIT) stdout = (stdout + String(chunk)).slice(0, STDERR_LIMIT);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string | Buffer) => {
      if (stderr.length < STDERR_LIMIT) stderr = (stderr + String(chunk)).slice(0, STDERR_LIMIT);
    });

    child.on("error", (error) => {
      if (!outcome) outcome = { state: "failed", detail: `起 ${payload.bin} 失败：${errorMessage(error)}` };
      finish();
    });

    child.on("close", (code, signal) => {
      if (!outcome) outcome = evaluate(code, signal);
      finish();
    });

    timeoutTimer = setTimeout(concludeTimeout, options.timeoutMs);

    try {
      child.stdin.end(JSON.stringify(payload.stdin(options.cwd)));
    } catch (error) {
      if (!outcome) outcome = { state: "failed", detail: `写 hook stdin 失败：${errorMessage(error)}` };
      finish();
    }
  });
}
