// 进程层：用当前产品的 bin/ans-mcp.cjs 真起一次 MCP，走
// initialize → notifications/initialized → tools/list，两次排序后比对工具名。
// 这里只回答「这份产品起不起得来、工具名对不对」，失败时把 stderr 原文带回去。
import { existsSync } from "node:fs";
import { KernelToolSchemas } from "@anysearch-cli/kernel";
import { errorText } from "../../error-text.js";
import {
  ChildProbe,
  OUTPUT_LIMIT,
  stderrSuffix,
  type ProbeOutcome,
  type VerifySpawn,
} from "./child.js";
import { isRecord } from "../../type-guards.js";

// 真正对外注册的是 apps/mcp 的 TOOL_REGISTRY；它和 KernelToolSchemas 的名字
// 由 apps/mcp 的 sdk-v2-schema 测试钉成双向相等，这里直接用 kernel 的 key。
const EXPECTED_MCP_TOOLS = Object.keys(KernelToolSchemas);

const INITIALIZE_ID = 1;
const TOOLS_ID = 2;
// 跟仓库其它 MCP 探针（scripts/mcp-smoke.mjs、dsh 插件）用同一个协议版本。
const PROTOCOL_VERSION = "2025-11-25";
// 单行上限借用输出上限：都防内存无限涨，值同源；真要分别调时再拆成两个常量。

export interface McpProbeOptions {
  spawn: VerifySpawn;
  /** 产品的 mcp bin 绝对路径。 */
  mcpBin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGraceMs: number;
}

/** 起一次真实的 MCP 并比对工具名。 */
export function probeMcp(options: McpProbeOptions): Promise<ProbeOutcome> {
  if (!existsSync(options.mcpBin)) {
    return Promise.resolve({
      state: "failed",
      detail: `找不到当前产品的 MCP 入口：${options.mcpBin}`,
    });
  }

  let probe: ChildProbe;
  try {
    const child = options.spawn(process.execPath, [options.mcpBin], {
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
        detail: `起 ans-mcp 后 ${options.timeoutMs}ms 内没走完 initialize → notifications/initialized → tools/list${stderrSuffix(output)}`,
      }),
      onClose: (code, signal, output) => ({
        state: "failed",
        detail: `ans-mcp 在 tools/list 之前退出（code=${String(code)}${signal ? `，signal=${signal}` : ""}）${stderrSuffix(output)}`,
      }),
      // tools/list 已经回来，但进程杀不掉：结论不能还写 ok，孤儿进程也算没收干净。
      onHardCap: (outcome) => outcome.state === "ok"
        ? { state: "failed", detail: outcome.detail + "；子进程没有在 SIGKILL 后退出" }
        : outcome,
    });
  } catch (error) {
    return Promise.resolve({ state: "failed", detail: `起 ans-mcp 失败：${errorText(error)}` });
  }

  let started = false;
  let negotiatedProtocol = "";
  let stdoutBuf = "";

  const send = (message: unknown) => {
    probe.write(JSON.stringify(message) + "\n");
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
        probe.conclude({
          state: "failed",
          detail: `initialize 返回错误：${JSON.stringify(message.error)}${probe.stderrSuffix()}`,
        });
        return;
      }
      if (!started) {
        started = true;
        negotiatedProtocol = isRecord(message.result) && typeof message.result.protocolVersion === "string"
          ? message.result.protocolVersion
          : "";
        if (negotiatedProtocol !== PROTOCOL_VERSION) {
          probe.conclude({
            state: "failed",
            detail: `协议版本对不上：请求 ${PROTOCOL_VERSION}，回 ${negotiatedProtocol || "未回显"}${probe.stderrSuffix()}`,
          });
          return;
        }
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: TOOLS_ID, method: "tools/list", params: {} });
      }
      return;
    }

    if (message.id !== TOOLS_ID) return;
    if (message.error) {
      probe.conclude({
        state: "failed",
        detail: `tools/list 返回错误：${JSON.stringify(message.error)}${probe.stderrSuffix()}`,
      });
      return;
    }

    const result = message.result;
    const tools = isRecord(result) && Array.isArray(result.tools) ? result.tools : null;
    if (!tools) {
      probe.conclude({ state: "failed", detail: `tools/list 没回 tools 数组${probe.stderrSuffix()}` });
      return;
    }
    const actual = tools
      .map((tool) => (isRecord(tool) && typeof tool.name === "string" ? tool.name : ""))
      .filter((name) => name.length > 0)
      .sort();
    const expected = [...EXPECTED_MCP_TOOLS].sort();
    const missing = expected.filter((name) => !actual.includes(name));
    const extra = actual.filter((name) => !expected.includes(name));
    if (missing.length === 0 && extra.length === 0) {
      probe.conclude({
        state: "ok",
        detail: `${expected.length} 个工具名对得上：${actual.join(", ")}；协商协议 ${negotiatedProtocol || "未回显"}`,
      });
      return;
    }
    probe.conclude({
      state: "failed",
      detail: `工具名对不上：缺 [${missing.join(", ")}]，多 [${extra.join(", ")}]${probe.stderrSuffix()}`,
    });
  };

  probe.child.stdout.on("data", (chunk: string | Buffer) => {
    stdoutBuf += String(chunk);
    // 先把完整行消费掉，再看剩下的半行：一次 chunk 里带很多条完整回包不该误判。
    for (;;) {
      const newline = stdoutBuf.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuf.slice(0, newline).trim();
      stdoutBuf = stdoutBuf.slice(newline + 1);
      if (line) handleLine(line);
    }
    if (stdoutBuf.length > OUTPUT_LIMIT) {
      probe.conclude({
        state: "failed",
        detail: `stdout 里有一行超过 ${OUTPUT_LIMIT} 字节还没有换行，这个 bin 不像在说 JSON-RPC${probe.stderrSuffix()}`,
      });
      stdoutBuf = "";
    }
  });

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

  return probe.done;
}
