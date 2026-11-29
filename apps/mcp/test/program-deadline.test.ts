// #654 — MCP 入口默认用共享的 8 秒时限（PROGRAM_REQUEST_TIMEOUT_MS）。
//
// 这里走的是完整的真实装配路径：`createDefaultEngine()` + `buildServer(engine)`，
// 不配任何 API key，用本机一个假 AnySearch 端点让请求几毫秒回来（不碰外网）：
//   - `engine.requestTimeoutMs` 和 `engine.retriever.requestTimeoutMs` 都是 8000，
//     `search_web`、`research_web`、`ans_chat` 三个工具共用这一份引擎；
//   - 调 `search_web` 和 `research_web`，`structuredContent.deadlineMs` 和文本 JSON
//     里的 `deadlineMs` 都是 8000；
//   - 即使环境里设了 `ANS_EVAL_REQUEST_TIMEOUT_MS`，MCP 也不吃那个变量，仍是 8000。

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROGRAM_REQUEST_TIMEOUT_MS } from "@anysearch-cli/kernel";
import { buildServer, createDefaultEngine } from "../src/server.js";
import { inMemoryRpc } from "./helpers/mcp-harness.js";

const MARKDOWN = [
  "## Search Results (1 results, 2ms)",
  "",
  "### 1. Local fixture result",
  "- **URL**: https://example.com/one",
  "- fixture snippet for MCP deadline integration test",
  "",
].join("\n");

async function startLocalAnySearchStub(): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    let body = "";
    try {
      for await (const chunk of req) body += chunk;
    } catch {
      res.destroy();
      return;
    }
    let parsed: { id?: number; method?: string } = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      // ignore non-JSON notification body
    }
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    };
    if (parsed.method === "initialize") {
      return reply({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "stub", version: "1" },
      });
    }
    if (parsed.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    if (parsed.method === "tools/call") {
      return reply({ content: [{ type: "text", text: MARKDOWN }] });
    }
    return reply({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: "http://127.0.0.1:" + port + "/mcp",
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test("MCP default engine uses 8000ms and search_web / research_web report structuredContent.deadlineMs === 8000", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-654-mcp-deadline-"));
  const domainsDir = join(dir, "domains");
  const dbPath = join(dir, "mcp.db");
  mkdirSync(domainsDir, { recursive: true });
  writeFileSync(join(domainsDir, "mcpdeadline.toml"), [
    'name = "mcpdeadline"',
    "[sources]",
    'enabled = ["anysearch"]',
    'urlAllowlist = ["example.com"]',
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n"), "utf8");

  const ENV_KEYS = [
    "ANS_DB_PATH",
    "ANS_DOMAINS_DIR",
    "ANS_DOMAIN",
    "ANS_ALLOW_ENV_OVERRIDE",
    "ANS_URL_ALLOWLIST",
    "HOME",
    "USERPROFILE",
    "ANYSEARCH_ENDPOINT",
    "ANYSEARCH_API_KEY",
    "TAVILY_API_KEY",
    "EXA_API_KEY",
    "ANS_EVAL_REQUEST_TIMEOUT_MS",
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  const stub = await startLocalAnySearchStub();
  let engine: ReturnType<typeof createDefaultEngine> | undefined;
  let server: ReturnType<typeof buildServer> | undefined;

  try {
    process.env.ANS_DB_PATH = dbPath;
    process.env.ANS_DOMAINS_DIR = domainsDir;
    process.env.ANS_DOMAIN = "mcpdeadline";
    process.env.ANS_ALLOW_ENV_OVERRIDE = "0";
    delete process.env.ANS_URL_ALLOWLIST;
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    process.env.ANYSEARCH_ENDPOINT = stub.endpoint;
    // 无 key 环境：不配任何搜索引擎 key 也能跑完这条测试。
    process.env.ANYSEARCH_API_KEY = "";
    process.env.TAVILY_API_KEY = "";
    process.env.EXA_API_KEY = "";
    // 评测变量设成别的值也不能带偏 MCP 的 8 秒预算。
    process.env.ANS_EVAL_REQUEST_TIMEOUT_MS = "15000";

    engine = createDefaultEngine();
    assert.equal(PROGRAM_REQUEST_TIMEOUT_MS, 8000, "共享常量本身是 8000");
    assert.equal(engine.requestTimeoutMs, 8000, "createDefaultEngine 拿到 8000（供给 search_web / research_web / ans_chat）");
    assert.equal(engine.retriever.requestTimeoutMs, 8000, "底层检索器也拿到 8000");

    server = buildServer(engine);
    const { rpc, notify } = await inMemoryRpc(server);
    const init = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "mcp-654-deadline-test", version: "0" },
    });
    assert.equal(init.result?.protocolVersion, "2025-11-25", "MCP 握手成功");
    notify("notifications/initialized");

    const searchRes = await rpc("tools/call", {
      name: "search_web",
      arguments: { query: "deadline check" },
    });
    assert.equal(searchRes.error, undefined, "search_web 没有协议错误");
    assert.notEqual(searchRes.result?.isError, true, "search_web 返回正常结果");
    assert.equal(
      searchRes.result?.structuredContent?.deadlineMs,
      8000,
      "search_web 的 structuredContent.deadlineMs 必须是 8000",
    );
    const searchDoc = JSON.parse(String(searchRes.result?.content?.[0]?.text ?? "{}"));
    assert.equal(searchDoc.deadlineMs, 8000, "search_web 文本半边也报 8000");

    const researchRes = await rpc("tools/call", {
      name: "research_web",
      arguments: { question: "deadline check", depth: "brief" },
    });
    assert.equal(researchRes.error, undefined, "research_web 没有协议错误");
    assert.notEqual(researchRes.result?.isError, true, "research_web 返回正常结果");
    assert.equal(
      researchRes.result?.structuredContent?.deadlineMs,
      8000,
      "research_web 的 structuredContent.deadlineMs 必须是 8000",
    );
    const researchDoc = JSON.parse(String(researchRes.result?.content?.[0]?.text ?? "{}"));
    assert.equal(researchDoc.deadlineMs, 8000, "research_web 文本半边也报 8000");
  } finally {
    if (server) await server.close();
    if (engine) {
      (engine.store as { close?: () => void }).close?.();
      engine.observation?.close?.();
    }
    await stub.close();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // best effort on Windows file handles
    }
  }
});
