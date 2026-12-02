// 进程层：用当前产品的 bin/ans-mcp.cjs 真起一次 MCP，走
// initialize → notifications/initialized → tools/list，两次排序后比对工具名。
// 这里只回答「这份产品起不起得来、工具名对不对」，失败时把 stderr 原文带回去。
import { existsSync } from "node:fs";
import { errorMessage, type VerifyChild, type VerifySpawn } from "./child.js";
import { isRecord } from "./guards.js";
import type { ProbeOutcome } from "./types.js";

// 与 apps/mcp/src/tools/index.ts 的 TOOL_REGISTRY 同一份名单。cli 不依赖
// @anysearch-cli/mcp 的源码（产品构建把 MCP 打进自己的 mcp/dist），所以这里
// 手抄一份；对不上时进程层会红，不会悄悄放过。
export const EXPECTED_MCP_TOOLS = [
  "ans_chat",
  "query_knowledge",
  "recall_memory",
  "research_web",
  "search_web",
] as const;

const INITIALIZE_ID = 1;
const TOOLS_ID = 2;
const PROTOCOL_VERSION = "2024-11-05";
const STDERR_LIMIT = 32 * 1024;

export interface McpProbeOptions {
  spawn: VerifySpawn;
  /** 产品的 mcp bin 绝对路径；找不到时传 undefined。 */
  mcpBin: string | undefined;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGraceMs: number;
}

/** 起一次真实的 MCP 并比对工具名。 */
export function probeMcp(options: McpProbeOptions): Promise<ProbeOutcome> {
  const bin = options.mcpBin;
  if (!bin || !existsSync(bin)) {
    return Promise.resolve({
      state: "failed",
      detail: `找不到当前产品的 MCP 入口：${bin ?? "<未找到 bin/ans-mcp.cjs>"}`,
    });
  }

  let child: VerifyChild;
  try {
    child = options.spawn(process.execPath, [bin], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    return Promise.resolve({ state: "failed", detail: `起 ans-mcp 失败：${errorMessage(error)}` });
  }

  // ES2022 libs (apps/cli) have no Promise.withResolvers; keep the executor form.
  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    let outcome: ProbeOutcome | undefined;
    let started = false;
    let stdoutBuf = "";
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

    // 结论先定，进程后收：超时是「5 秒内没走完」，不是「我发了信号」。
    // 先挂好终止计时器再发信号，测试里的假子进程同步 close 也不会留下悬空定时器。
    const conclude = (result: ProbeOutcome) => {
      if (outcome) return;
      outcome = result;
      clearTimeout(timeoutTimer);
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* close/hard timer 仍会给结论 */ }
      }, options.killGraceMs);
      hardTimer = setTimeout(() => {
        if (outcome?.state === "ok") {
          outcome = { state: "failed", detail: outcome.detail + "；子进程没有在 SIGKILL 后退出" };
        }
        finish();
      }, options.killGraceMs * 3);
      try { child.kill("SIGTERM"); } catch { /* 同上 */ }
    };

    const send = (message: unknown) => {
      try {
        child.stdin.write(JSON.stringify(message) + "\n");
      } catch (error) {
        conclude({ state: "failed", detail: `写 MCP 请求失败：${errorMessage(error)}` });
      }
    };

    const handleLine = (line: string) => {
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) return;
        message = parsed;
      } catch {
        // 非协议输出（日志之类）不当回包。
        return;
      }

      if (message.id === INITIALIZE_ID) {
        if (message.error) {
          conclude({ state: "failed", detail: `initialize 返回错误：${JSON.stringify(message.error)}${stderrSuffix()}` });
          return;
        }
        if (!started) {
          started = true;
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: TOOLS_ID, method: "tools/list", params: {} });
        }
        return;
      }

      if (message.id !== TOOLS_ID) return;
      if (message.error) {
        conclude({ state: "failed", detail: `tools/list 返回错误：${JSON.stringify(message.error)}${stderrSuffix()}` });
        return;
      }

      const result = message.result;
      const tools = isRecord(result) && Array.isArray(result.tools) ? result.tools : null;
      if (!tools) {
        conclude({ state: "failed", detail: `tools/list 没回 tools 数组${stderrSuffix()}` });
        return;
      }
      const actual = tools
        .map((tool) => (isRecord(tool) && typeof tool.name === "string" ? tool.name : ""))
        .filter((name) => name.length > 0)
        .sort();
      const expected: string[] = [...EXPECTED_MCP_TOOLS].sort();
      const missing = expected.filter((name) => !actual.includes(name));
      const extra = actual.filter((name) => !expected.includes(name));
      if (missing.length === 0 && extra.length === 0 && actual.length === expected.length) {
        conclude({ state: "ok", detail: `5 个工具名对得上：${actual.join(", ")}` });
        return;
      }
      conclude({
        state: "failed",
        detail: `工具名对不上：缺 [${missing.join(", ")}]，多 [${extra.join(", ")}]${stderrSuffix()}`,
      });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      stdoutBuf += String(chunk);
      for (;;) {
        const newline = stdoutBuf.indexOf("\n");
        if (newline < 0) break;
        const line = stdoutBuf.slice(0, newline).trim();
        stdoutBuf = stdoutBuf.slice(newline + 1);
        if (line) handleLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string | Buffer) => {
      if (stderr.length < STDERR_LIMIT) stderr = (stderr + String(chunk)).slice(0, STDERR_LIMIT);
    });

    child.on("error", (error) => {
      conclude({ state: "failed", detail: `起 ans-mcp 失败：${errorMessage(error)}` });
    });

    child.on("close", (code, signal) => {
      if (!outcome) {
        outcome = {
          state: "failed",
          detail: `ans-mcp 在 tools/list 之前退出（code=${String(code)}${signal ? `，signal=${signal}` : ""}）${stderrSuffix()}`,
        };
      }
      finish();
    });

    timeoutTimer = setTimeout(() => {
      conclude({
        state: "failed",
        detail: `起 ans-mcp 后 ${options.timeoutMs}ms 内没走完 initialize → notifications/initialized → tools/list${stderrSuffix()}`,
      });
    }, options.timeoutMs);

    send({
      jsonrpc: "2.0",
      id: INITIALIZE_ID,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ans-host-verify", version: "0" },
      },
    });
  });
}
