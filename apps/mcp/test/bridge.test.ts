// #1127 — thin stdio bridge. Spawns the real entry with `--bridge` and drives
// newline-delimited JSON-RPC over its stdio. Covers discovery/reuse, cold
// daemon spawn + /health wait, concurrent bridges, forwarded headers (token,
// x-ans-project, negotiated MCP-Protocol-Version), initialize/initialized,
// 5-tool tools/call, cancellation, long requests, and bridge-side purity
// (no DB file, no process row).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import express from "express";
import type { CompositionResult } from "@anysearch-cli/kernel";
import { ANS_PROJECT_HEADER, encodeProjectHeader } from "@anysearch-cli/kernel/wire-headers";
import { createHttpApp } from "../src/http.js";
import { createMcpToolState } from "../src/tool-state.js";
import { createMockEngine } from "./helpers/mock-engine.js";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(MCP_DIR, "src", "index.ts");
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const TOOL_NAMES = ["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"];
const CALL_ARGS: Record<string, Record<string, unknown>> = {
  search_web: { query: "hello world" },
  research_web: { question: "what is rust", depth: "brief" },
  recall_memory: { query: "rust", limit: 3 },
  query_knowledge: { query: "rust" },
  ans_chat: { message: "hello" },
};
const LEGACY = "2025-11-25";
const MODERN = "2026-07-28";

interface JsonRpcResult {
  protocolVersion?: string;
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  tools?: Array<{ name?: string }>;
  [key: string]: unknown;
}

interface JsonRpcFrame {
  id?: number | string | null;
  method?: string;
  result?: JsonRpcResult;
  error?: { code?: number; message?: string };
  [key: string]: unknown;
}

interface RecordedBody {
  id?: number | string | null;
  method?: string;
  [key: string]: unknown;
}

interface ProcessRow {
  pid: number;
  entry: string;
  endedAt: string | null;
}

interface DiscoveryRecord {
  version: number;
  url: string;
  pid: number;
  startedAt: string;
  buildId: string | null;
  domain: string;
  host: string;
  instanceId: string;
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: RecordedBody | null;
}

function tempDir(t: TestContext, prefix: string): { dir: string; cleanup: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = async (): Promise<void> => {
    // Detached daemons outlive the bridge, and t.after hooks do not guarantee
    // our kill step runs before this cleanup. Kill whatever this sandbox
    // published first, then remove its files.
    const mcpDir = join(dir, ".ans", "mcp");
    try {
      for (const name of readdirSync(mcpDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const record = JSON.parse(readFileSync(join(mcpDir, name), "utf8")) as { pid?: unknown };
          if (typeof record.pid === "number" && record.pid !== process.pid) killPid(record.pid);
        } catch { /* ignore a torn record */ }
      }
    } catch { /* no discovery dir */ }
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { /* best effort */ }
  };
  t.after(cleanup);
  return { dir, cleanup };
}

function tempProject(t: TestContext, tag: string): string {
  const { dir } = tempDir(t, "ans-bridge-project-" + tag + "-");
  mkdirSync(join(dir, ".git"));
  return dir;
}

function sandboxEnv(home: string, dbPath: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANS_|ANYSEARCH_|EXA_|TAVILY_)/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.ANS_DB_PATH = dbPath;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function discoveryPath(home: string, domain = "default"): string {
  return join(home, ".ans", "mcp", domain + ".json");
}

function writeDiscovery(home: string, entry: { url: string; pid: number; instanceId: string }, domain = "default"): void {
  const path = discoveryPath(home, domain);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    url: entry.url,
    pid: entry.pid,
    startedAt: new Date().toISOString(),
    buildId: null,
    domain,
    host: hostname(),
    instanceId: entry.instanceId,
  }) + "\n", "utf8");
}

function readDiscovery(home: string, domain = "default"): DiscoveryRecord {
  return JSON.parse(readFileSync(discoveryPath(home, domain), "utf8")) as DiscoveryRecord;
}

function writeToken(home: string, token: string): void {
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "server-token"), token + "\n", "utf8");
}

function processRows(dbPath: string): ProcessRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT pid, entry, ended_at AS endedAt FROM process_records ORDER BY id").all() as Array<Record<string, unknown>>)
      .map((row) => ({
        pid: Number(row.pid),
        entry: String(row.entry),
        endedAt: typeof row.endedAt === "string" ? row.endedAt : null,
      }));
  } finally {
    db.close();
  }
}

function freePort(): Promise<number> {
  const deferred = Promise.withResolvers<number>();
  const probe = createNetServer();
  probe.once("error", deferred.reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    probe.close((error) => error ? deferred.reject(error) : deferred.resolve(port));
  });
  return deferred.promise;
}

function killPid(pid: number): void {
  try { process.kill(pid); } catch { /* already gone */ }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitFor(condition: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  const deadline = Date.now() + timeoutMs;
  const tick = () => {
    if (condition()) {
      deferred.resolve();
      return;
    }
    if (Date.now() >= deadline) {
      deferred.reject(new Error("timed out waiting for " + label));
      return;
    }
    setTimeout(tick, 25);
  };
  tick();
  return deferred.promise;
}

// The in-process fake daemon's tools read this process's env (captureHostEnv);
// sandbox it so ans_chat stays on the offline "not configured" path.
function replaceProcessEnv(t: TestContext, next: NodeJS.ProcessEnv): void {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, next);
  t.after(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  });
}

function sleep(ms: number): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  setTimeout(() => deferred.resolve(), ms);
  return deferred.promise;
}

interface BridgeHarness {
  child: ChildProcess;
  frames: JsonRpcFrame[];
  badStdoutLines: string[];
  rpc: (method: string, params?: unknown, forcedId?: number) => Promise<JsonRpcFrame>;
  notify: (method: string, params?: unknown) => void;
  sendRaw: (line: string) => void;
  stderr: () => string;
  closeStdin: () => void;
  waitExit: (timeoutMs?: number) => Promise<number | null>;
  kill: () => void;
}

function spawnBridge(env: NodeJS.ProcessEnv, cwd: string): BridgeHarness {
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, ENTRY, "--bridge"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  const frames: JsonRpcFrame[] = [];
  const badStdoutLines: string[] = [];
  const pending = new Map<number, {
    resolve: (frame: JsonRpcFrame) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let frame: JsonRpcFrame;
      try {
        frame = JSON.parse(line) as JsonRpcFrame;
      } catch {
        badStdoutLines.push(line);
        continue;
      }
      frames.push(frame);
      if (typeof frame.id === "number" && pending.has(frame.id)) {
        const entry = pending.get(frame.id)!;
        pending.delete(frame.id);
        clearTimeout(entry.timer);
        entry.resolve(frame);
      }
    }
  });
  child.once("exit", (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(
        "bridge exited before replying (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr.slice(-600),
      ));
    }
    pending.clear();
  });

  const rpc = (method: string, params?: unknown, forcedId?: number): Promise<JsonRpcFrame> => {
    const deferred = Promise.withResolvers<JsonRpcFrame>();
    const id = forcedId ?? nextId++;
    if (forcedId !== undefined && forcedId >= nextId) nextId = forcedId + 1;
    const timer = setTimeout(() => {
      pending.delete(id);
      deferred.reject(new Error(method + " timed out; stderr: " + stderr.slice(-800)));
    }, 40000);
    pending.set(id, { resolve: deferred.resolve, reject: deferred.reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n");
    return deferred.promise;
  };
  const notify = (method: string, params?: unknown): void => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  };
  const sendRaw = (line: string): void => { child.stdin.write(line); };
  const closeStdin = (): void => { child.stdin.end(); };
  const waitExit = (timeoutMs = 15000): Promise<number | null> => {
    const deferred = Promise.withResolvers<number | null>();
    if (child.exitCode !== null) {
      deferred.resolve(child.exitCode);
      return deferred.promise;
    }
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      deferred.resolve(code);
    });
    return deferred.promise;
  };
  return {
    child,
    frames,
    badStdoutLines,
    rpc,
    notify,
    sendRaw,
    stderr: () => stderr,
    closeStdin,
    waitExit,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}

function spawnDaemon(args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, ENTRY, "--transport", "http", "--daemon", ...args], {
    cwd: MCP_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  return { child, stderr: () => stderr };
}

function waitDaemonReady(child: ChildProcess, stderr: () => string): Promise<number> {
  const deferred = Promise.withResolvers<number>();
  let settled = false;
  child.stderr.on("data", () => {
    if (settled) return;
    const match = /HTTP daemon on port (\d+)/.exec(stderr());
    if (match) {
      settled = true;
      deferred.resolve(Number(match[1]));
    }
  });
  child.once("exit", (code, signal) => {
    if (settled) return;
    settled = true;
    deferred.reject(new Error("daemon exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr().slice(-600)));
  });
  return deferred.promise;
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const deferred = Promise.withResolvers<void>();
  const timer = setTimeout(() => { child.kill(); }, 15000);
  child.once("exit", () => {
    clearTimeout(timer);
    deferred.resolve();
  });
  child.kill("SIGTERM");
  await deferred.promise;
}

interface FakeDaemon {
  url: string;
  instanceId: string;
  recorded: RecordedRequest[];
  close: () => Promise<void>;
}

async function startFakeDaemon(token: string): Promise<FakeDaemon> {
  const instanceId = randomUUID();
  const healthPayload = {
    status: "ok",
    server: "anysearch-mcp",
    version: "0.0.0",
    buildId: null,
    commit: null,
    builtAt: null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    instanceId,
    domain: "default",
  };
  const recorded: RecordedRequest[] = [];
  const app = express();
  // Pre-parse only so the test can record the body; createHttpApp's own parser
  // skips an already-parsed request.
  app.use(express.json({ limit: "1mb" }));
  app.use((req, _res, next) => {
    recorded.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: req.body });
    next();
  });
  app.use(createHttpApp(
    createMockEngine() as unknown as CompositionResult,
    createMcpToolState(),
    { daemon: { token, health: () => healthPayload } },
  ));
  const server = createHttpServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: "http://127.0.0.1:" + port,
    instanceId,
    recorded,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

async function handshake(bridge: BridgeHarness, protocolVersion = LEGACY): Promise<JsonRpcFrame> {
  const init = await bridge.rpc("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "bridge-test", version: "0" },
  });
  assert.equal(init.result?.protocolVersion, LEGACY, "initialize negotiates to " + LEGACY);
  bridge.notify("notifications/initialized");
  return bridge.rpc("tools/list", {});
}

function assertToolList(tools: unknown, label: string): void {
  assert.equal(Array.isArray(tools), true, label + ": tools is an array");
  const list = tools as Array<{ name?: string }>;
  assert.equal(list.length, TOOL_NAMES.length, label + ": 5 tools");
  for (const name of TOOL_NAMES) {
    assert.ok(list.some((tool) => tool.name === name), label + ": lists " + name);
  }
}

test("bridge reuses a healthy daemon and forwards the JSON-RPC contract", { timeout: 60000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-fake-");
  const project = tempProject(t, "fake");
  const dbPath = join(home.dir, "ans.db");
  const token = "bridge-fake-token";
  const fake = await startFakeDaemon(token);
  t.after(() => fake.close());
  writeToken(home.dir, token);
  writeDiscovery(home.dir, { url: fake.url, pid: process.pid, instanceId: fake.instanceId });
  const env = sandboxEnv(home.dir, dbPath);
  replaceProcessEnv(t, env);
  const bridge = spawnBridge(env, project);
  t.after(() => bridge.kill());
  try {
    const list = await handshake(bridge, MODERN);
    await waitFor(
      () => fake.recorded.some((req) => req.body?.method === "notifications/initialized"),
      5000,
      "notifications/initialized forwarded",
    );
    assertToolList(list.result?.tools, "bridge");

    for (const name of TOOL_NAMES) {
      const response = await bridge.rpc("tools/call", { name, arguments: CALL_ARGS[name] });
      const result = response.result;
      assert.ok(result, "tools/call " + name + " returned a result");
      if (name === "ans_chat") {
        assert.equal(result?.isError, true, "ans_chat offline: missing config is an error result");
        assert.match(String(result?.content?.[0]?.text ?? ""), /not configured/);
      } else {
        assert.notEqual(result?.isError, true, "tools/call " + name + " is not an error");
        const text = result?.content?.[0]?.text;
        assert.equal(typeof text === "string" && text.length > 0, true, "tools/call " + name + " has text content");
      }
    }

    // Concurrent requests share the same daemon.
    const [concurrentA, concurrentB] = await Promise.all([
      bridge.rpc("tools/list", {}),
      bridge.rpc("tools/list", {}),
    ]);
    assert.equal(concurrentA.result?.tools?.length, TOOL_NAMES.length, "concurrent request A");
    assert.equal(concurrentB.result?.tools?.length, TOOL_NAMES.length, "concurrent request B");

    // Malformed input is rejected locally instead of reaching the daemon.
    bridge.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 21 }) + "\n");
    await waitFor(() => bridge.frames.some((frame) => frame.id === 21), 5000, "id without method rejected");
    assert.equal(bridge.frames.find((frame) => frame.id === 21)?.error?.code, -32600);
    bridge.sendRaw("{}\n");
    await waitFor(
      () => bridge.frames.some((frame) => frame.id === null && frame.error?.code === -32600),
      5000,
      "garbage input rejected",
    );
    const beforeBatch = bridge.frames.length;
    bridge.sendRaw(JSON.stringify([{ jsonrpc: "2.0", id: 22, method: "tools/list" }]) + "\n");
    await waitFor(
      () => bridge.frames.slice(beforeBatch).some((frame) => frame.id === null && frame.error?.code === -32600),
      5000,
      "batch rejected",
    );
    const afterBatch = await bridge.rpc("tools/list", {});
    assert.equal(afterBatch.result?.tools?.length, TOOL_NAMES.length, "bridge still serves after rejected input");
    assert.equal(bridge.frames.some((frame) => frame.id === 22), false, "batch items are not dispatched");

    const mcpRequests = fake.recorded.filter((req) => req.method === "POST" && req.url === "/mcp");
    assert.equal(mcpRequests.length >= TOOL_NAMES.length + 4, true, "all requests reached the daemon");
    const expectedProject = encodeProjectHeader(realpathSync(project));
    for (const req of mcpRequests) {
      assert.equal(req.headers.authorization, "Bearer " + token, "bearer token forwarded");
      assert.equal(req.headers[ANS_PROJECT_HEADER], expectedProject, "x-ans-project carries the encoded project root");
    }
    const initializeRequests = mcpRequests.filter((req) => req.body?.method === "initialize");
    assert.equal(initializeRequests.length, 1, "one initialize request");
    assert.equal(initializeRequests[0]!.headers["mcp-protocol-version"], undefined, "initialize sends no negotiated version header");
    for (const req of mcpRequests) {
      if (req.body?.method === "initialize") continue;
      assert.equal(req.headers["mcp-protocol-version"], LEGACY, "non-initialize requests carry the negotiated version");
    }

    assert.equal(existsSync(dbPath), false, "the bridge never opens or creates the SQLite database");
    assert.deepEqual(bridge.badStdoutLines, [], "bridge stdout carries JSON-RPC frames only");
    bridge.closeStdin();
    const exitCode = await bridge.waitExit();
    assert.equal(exitCode, 0, "bridge exits cleanly on stdin EOF: " + bridge.stderr());
  } finally {
    bridge.kill();
  }
});

test("notifications/cancelled aborts the in-flight HTTP request; long requests keep running", { timeout: 60000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-cancel-");
  const project = tempProject(t, "cancel");
  const dbPath = join(home.dir, "ans.db");
  const token = "bridge-cancel-token";
  writeToken(home.dir, token);
  const instanceId = randomUUID();
  const healthPayload = {
    status: "ok",
    server: "anysearch-mcp",
    version: "0.0.0",
    buildId: null,
    commit: null,
    builtAt: null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    instanceId,
    domain: "default",
  };
  const holdReceived = Promise.withResolvers<void>();
  const holdAborted = Promise.withResolvers<void>();
  let slowRequests = 0;
  let fastRequests = 0;
  const server: HttpServer = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    if (req.method === "POST" && req.url === "/mcp") {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body: JsonRpcFrame | null = null;
        try { body = JSON.parse(raw) as JsonRpcFrame; } catch { /* ignore */ }
        if (body?.id === 7) {
          holdReceived.resolve();
          res.on("close", () => {
            if (!res.writableEnded) holdAborted.resolve();
          });
          return;
        }
        if (body?.id === 12) {
          // An SSE stream that closes without a JSON-RPC frame must not leave
          // the host request hanging.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end();
          return;
        }
        if (body?.id === 13) {
          // No trailing newline: the bridge must flush the trailing SSE line.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end("data: " + JSON.stringify({ jsonrpc: "2.0", id: 13, result: { content: [{ type: "text", text: "sse-ok-你好" }] } }));
          return;
        }
        if (body?.id === 14) {
          // Multi-line data: lines join with "\n" and dispatch on the blank line.
          res.writeHead(200, { "content-type": "text/event-stream" });
          const payload = JSON.stringify(
            { jsonrpc: "2.0", id: 14, result: { content: [{ type: "text", text: "multi-ok" }] } },
            null,
            2,
          );
          res.end("event: message\n" + payload.split("\n").map((line) => "data: " + line).join("\n") + "\n\n");
          return;
        }
        if (body?.id === 15) {
          // A result arrives, then the stream breaks: the bridge must emit
          // exactly one frame, never a second error frame for the same id.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            "data: " + JSON.stringify({ jsonrpc: "2.0", id: 15, result: { content: [{ type: "text", text: "sse-then-break" }] } }) + "\n\n",
            () => { res.socket?.destroy(); },
          );
          return;
        }
        if (body?.id === 8) {
          slowRequests += 1;
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "slow-ok" }] } }));
          }, 1200);
          return;
        }
        if (body?.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        fastRequests += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "fast-" + String(body.id) }] } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  }));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  writeDiscovery(home.dir, { url: "http://127.0.0.1:" + port, pid: process.pid, instanceId });
  const env = sandboxEnv(home.dir, dbPath);
  const bridge = spawnBridge(env, project);
  t.after(() => bridge.kill());
  try {
    bridge.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }) + "\n");
    await holdReceived.promise;
    bridge.notify("notifications/cancelled", { requestId: 7 });
    await holdAborted.promise;
    await sleep(300);
    assert.equal(bridge.frames.some((frame) => frame.id === 7), false, "cancelled request emits no response frame");

    const truncated = await bridge.rpc("tools/call", { name: "search_web", arguments: { query: "truncated" } }, 12);
    assert.equal(truncated.id, 12);
    assert.equal(truncated.error?.code, -32603, "a truncated SSE stream ends with an explicit JSON-RPC error");

    const tail = await bridge.rpc("tools/call", { name: "search_web", arguments: { query: "tail" } }, 13);
    assert.equal(tail.id, 13);
    assert.equal(tail.result?.content?.[0]?.text, "sse-ok-你好", "a trailing SSE line without a newline is flushed");

    const multi = await bridge.rpc("tools/call", { name: "search_web", arguments: { query: "multi" } }, 14);
    assert.equal(multi.id, 14);
    assert.equal(multi.result?.content?.[0]?.text, "multi-ok", "multi-line SSE data joins into one event");

    const broken = await bridge.rpc("tools/call", { name: "search_web", arguments: { query: "break" } }, 15);
    assert.equal(broken.id, 15);
    assert.equal(broken.result?.content?.[0]?.text, "sse-then-break", "a result before the break is kept");
    await sleep(200);
    const id15 = bridge.frames.filter((frame) => frame.id === 15);
    assert.equal(id15.length, 1, "a stream broken after a result emits exactly one frame");
    assert.equal(id15[0]?.error, undefined, "no error frame follows an emitted result");

    const slow = await bridge.rpc("tools/call", { name: "search_web", arguments: { query: "slow" } }, 8);
    assert.equal(slow.id, 8);
    assert.equal(slow.result?.content?.[0]?.text, "slow-ok", "long request is not cut by a short timeout");
    assert.equal(slowRequests, 1);

    const [first, second] = await Promise.all([bridge.rpc("tools/list", {}), bridge.rpc("tools/list", {})]);
    assert.equal(first.result?.content?.[0]?.text, "fast-" + String(first.id), "concurrent request A");
    assert.equal(second.result?.content?.[0]?.text, "fast-" + String(second.id), "concurrent request B");
    assert.equal(fastRequests, 2);
    assert.equal(bridge.frames.some((frame) => frame.id === 7), false, "the cancelled id never gets a frame");
    bridge.closeStdin();
    assert.equal(await bridge.waitExit(), 0, "bridge exits after EOF: " + bridge.stderr());
  } finally {
    bridge.kill();
  }
});

test("bridge reports an existing daemon that rejects its token instead of waiting for a new daemon", { timeout: 30000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-auth-");
  const project = tempProject(t, "auth");
  const dbPath = join(home.dir, "ans.db");
  const token = "bridge-auth-token";
  const fake = await startFakeDaemon(token);
  t.after(() => fake.close());
  writeToken(home.dir, token);
  writeDiscovery(home.dir, { url: fake.url, pid: process.pid, instanceId: fake.instanceId });
  const env = sandboxEnv(home.dir, dbPath, { ANS_SERVER_TOKEN: "wrong-token" });
  const bridge = spawnBridge(env, project);
  t.after(() => bridge.kill());
  try {
    const started = Date.now();
    const init = await bridge.rpc("initialize", {
      protocolVersion: MODERN,
      capabilities: {},
      clientInfo: { name: "bridge-auth", version: "0" },
    });
    assert.equal(init.error?.code, -32603);
    assert.match(String(init.error?.message ?? ""), /rejected this process's bearer token/);
    assert.equal(Date.now() - started < 5000, true, "unauthorized daemon fails fast, not after the ready timeout");
    assert.equal(fake.recorded.some((req) => req.url === "/mcp"), false, "no request reached the daemon");
    assert.equal(existsSync(dbPath), false, "no second daemon was started");
  } finally {
    bridge.kill();
  }
});

test("stdin EOF exits promptly even while a cold daemon cannot start", { timeout: 30000 }, async (t) => {
  const root = tempDir(t, "ans-bridge-eof-");
  // A file where HOME should be makes the neutral-dir mkdir and daemon spawn
  // fail; the bridge must still leave as soon as stdin closes.
  const fakeHome = join(root.dir, "not-a-directory");
  writeFileSync(fakeHome, "x", "utf8");
  const env = sandboxEnv(fakeHome, join(root.dir, "ans.db"));
  const bridge = spawnBridge(env, root.dir);
  t.after(() => bridge.kill());
  bridge.closeStdin();
  const exitCode = await bridge.waitExit(5000);
  assert.equal(exitCode, 0, "bridge exits on stdin EOF without waiting for the warm-up: " + bridge.stderr());
});

test("bridge spawns a shared daemon on demand and EOF leaves the daemon running", { timeout: 120000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-spawn-");
  const project = tempProject(t, "spawn");
  const dbPath = join(home.dir, "ans.db");
  const env = sandboxEnv(home.dir, dbPath);
  const bridge = spawnBridge(env, project);
  let daemonPid: number | undefined;
  t.after(() => {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  });
  try {
    const list = await handshake(bridge, MODERN);
    assertToolList(list.result?.tools, "cold bridge: " + bridge.stderr());

    const discovery = readDiscovery(home.dir);
    daemonPid = discovery.pid;
    assert.notEqual(discovery.pid, bridge.child.pid, "the daemon is its own process, not the bridge");
    assert.equal(discovery.domain, "default");
    assert.equal(discovery.host, hostname());
    assert.equal(discovery.url.startsWith("http://127.0.0.1:"), true);

    const rows = processRows(dbPath);
    const openRows = rows.filter((row) => row.endedAt === null);
    assert.equal(openRows.length, 1, "exactly one open process row: " + JSON.stringify(rows));
    assert.equal(openRows[0]!.entry, "mcp");
    assert.equal(openRows[0]!.pid, discovery.pid);
    assert.equal(rows.some((row) => row.pid === bridge.child.pid), false, "the bridge registers no process row");
    assert.equal(existsSync(join(home.dir, ".ans", "mcp-neutral")), true, "daemon runs from the neutral cwd directory");

    bridge.closeStdin();
    const exitCode = await bridge.waitExit();
    assert.equal(exitCode, 0, "bridge exits on stdin EOF: " + bridge.stderr());
    const token = readFileSync(join(home.dir, ".ans", "server-token"), "utf8").trim();
    const health = await fetch(discovery.url + "/health", { headers: { Authorization: "Bearer " + token } });
    assert.equal(health.status, 200, "daemon survives the bridge's EOF");
    await health.body?.cancel();
    assert.equal(isAlive(discovery.pid), true, "the daemon keeps running after the bridge exits");
  } finally {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  }
});

test("two concurrent bridges share one daemon", { timeout: 150000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-shared-");
  const project = tempProject(t, "shared");
  const dbPath = join(home.dir, "ans.db");
  const env = sandboxEnv(home.dir, dbPath);
  const bridgeA = spawnBridge(env, project);
  const bridgeB = spawnBridge(env, project);
  let daemonPid: number | undefined;
  t.after(() => {
    bridgeA.kill();
    bridgeB.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  });
  try {
    const [listA, listB] = await Promise.all([handshake(bridgeA, LEGACY), handshake(bridgeB, LEGACY)]);
    assertToolList(listA.result?.tools, "concurrent bridge A");
    assertToolList(listB.result?.tools, "concurrent bridge B");

    const discovery = readDiscovery(home.dir);
    daemonPid = discovery.pid;
    assert.notEqual(discovery.pid, bridgeA.child.pid);
    assert.notEqual(discovery.pid, bridgeB.child.pid);
    // The losing daemon registers before it loses the lock and ends its row on
    // exit; wait for that exit instead of racing it against the DB read.
    await waitFor(() => {
      try {
        return processRows(dbPath).filter((row) => row.endedAt === null && row.entry === "mcp").length === 1;
      } catch {
        return false;
      }
    }, 15000, "the losing daemon ends its process row");
    const rows = processRows(dbPath);
    const openRows = rows.filter((row) => row.endedAt === null && row.entry === "mcp");
    assert.equal(openRows.length, 1, "one shared daemon process row: " + JSON.stringify(rows));
    assert.equal(openRows[0]!.pid, discovery.pid);
    assert.equal(
      rows.some((row) => row.pid === bridgeA.child.pid || row.pid === bridgeB.child.pid),
      false,
      "neither bridge registers a process row",
    );
  } finally {
    bridgeA.kill();
    bridgeB.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  }
});

test("bridge reuses an already-running healthy daemon instead of starting another", { timeout: 120000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-reuse-");
  const project = tempProject(t, "reuse");
  const dbPath = join(home.dir, "ans.db");
  const env = sandboxEnv(home.dir, dbPath);
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(() => stopDaemon(daemon.child));
  let bridge: BridgeHarness | undefined;
  try {
    const readyPort = await waitDaemonReady(daemon.child, daemon.stderr);
    assert.equal(readyPort, port, daemon.stderr());

    // Start the bridge only after the daemon published its discovery: an eager
    // bridge started earlier would spawn a second daemon and race this one.
    bridge = spawnBridge(env, project);
    const list = await handshake(bridge, LEGACY);
    assertToolList(list.result?.tools, "reused daemon bridge");

    const discovery = readDiscovery(home.dir);
    assert.equal(discovery.pid, daemon.child.pid, "the bridge forwarded to the existing daemon");
    const rows = processRows(dbPath).filter((row) => row.endedAt === null);
    assert.equal(rows.length, 1, "only the existing daemon has an open process row: " + JSON.stringify(rows));
    assert.equal(rows[0]!.pid, daemon.child.pid);
    assert.equal(processRows(dbPath).some((row) => row.pid === bridge.child.pid), false, "the bridge registers no process row");
  } finally {
    bridge?.kill();
    await stopDaemon(daemon.child);
  }
});

test("bridge exits 0 promptly when stdout closes (EPIPE)", { timeout: 30000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-epipe-");
  const project = tempProject(t, "epipe");
  const dbPath = join(home.dir, "ans.db");
  const token = "bridge-epipe-token";
  const fake = await startFakeDaemon(token);
  t.after(() => fake.close());
  writeToken(home.dir, token);
  writeDiscovery(home.dir, { url: fake.url, pid: process.pid, instanceId: fake.instanceId });
  const env = sandboxEnv(home.dir, dbPath);
  replaceProcessEnv(t, env);
  const bridge = spawnBridge(env, project);
  t.after(() => bridge.kill());
  try {
    await handshake(bridge, LEGACY);
    bridge.child.stdout.destroy();
    bridge.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "tools/list" }) + "\n");
    const started = Date.now();
    const code = await bridge.waitExit(5000);
    assert.equal(code, 0, "EPIPE exits 0: " + bridge.stderr());
    assert.equal(Date.now() - started < 3000, true, "EPIPE exits without waiting for drain");
  } finally {
    bridge.kill();
  }
});

test("a bridge-managed daemon idle-exits after explicit ANS_MCP_IDLE_MS and the next request relaunches it", { timeout: 120000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-idle-");
  const project = tempProject(t, "idle");
  const dbPath = join(home.dir, "ans.db");
  const env = sandboxEnv(home.dir, dbPath, { ANS_MCP_IDLE_MS: "600" });
  const bridge = spawnBridge(env, project);
  const pids: number[] = [];
  t.after(() => {
    bridge.kill();
    for (const pid of pids) killPid(pid);
  });
  try {
    const first = await handshake(bridge, LEGACY);
    assertToolList(first.result?.tools, "first daemon: " + bridge.stderr());
    const firstPid = readDiscovery(home.dir).pid;
    pids.push(firstPid);

    await waitFor(
      () => !isAlive(firstPid) && !existsSync(discoveryPath(home.dir)),
      30000,
      "idle-exit daemon exits and clears discovery",
    );

    const init = await bridge.rpc("initialize", {
      protocolVersion: LEGACY,
      capabilities: {},
      clientInfo: { name: "bridge-idle", version: "0" },
    });
    assert.equal(init.result?.protocolVersion, LEGACY, "the next request relaunches a daemon: " + bridge.stderr());
    bridge.notify("notifications/initialized");
    const list = await bridge.rpc("tools/list", {});
    assertToolList(list.result?.tools, "relaunched daemon");

    const secondPid = readDiscovery(home.dir).pid;
    pids.push(secondPid);
    assert.notEqual(secondPid, firstPid, "a new daemon was started for the request after idle exit");
    assert.equal(isAlive(secondPid), true);
  } finally {
    bridge.kill();
  }
});

test("pending requests error when the daemon dies, are not replayed, and the next request re-pulls", { timeout: 120000 }, async (t) => {
  const home = tempDir(t, "ans-bridge-crash-");
  const project = tempProject(t, "crash");
  const dbPath = join(home.dir, "ans.db");
  const token = "bridge-crash-token";
  writeToken(home.dir, token);
  const instanceId = randomUUID();
  const healthPayload = {
    status: "ok",
    server: "anysearch-mcp",
    version: "0.0.0",
    buildId: null,
    commit: null,
    builtAt: null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    instanceId,
    domain: "default",
  };
  const recorded: Array<RecordedBody | null> = [];
  const held = new Map<number, ServerResponse>();
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use((req, res, next) => {
    const body = req.body as RecordedBody | null;
    if (body && typeof body === "object") recorded.push(body);
    if (body?.id === 31 || body?.id === 32) {
      held.set(body.id, res);
      return;
    }
    next();
  });
  app.use(createHttpApp(
    createMockEngine() as unknown as CompositionResult,
    createMcpToolState(),
    { daemon: { token, health: () => healthPayload } },
  ));
  const server: HttpServer = createHttpServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  let serverClosed = false;
  const closeServer = (): Promise<void> => {
    if (serverClosed) return Promise.resolve();
    serverClosed = true;
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    server.closeAllConnections?.();
    return promise;
  };
  t.after(() => closeServer());
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  writeDiscovery(home.dir, { url: "http://127.0.0.1:" + port, pid: process.pid, instanceId });
  const env = sandboxEnv(home.dir, dbPath);
  const bridge = spawnBridge(env, project);
  let daemonPid: number | undefined;
  t.after(() => {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  });
  try {
    await handshake(bridge, LEGACY);
    bridge.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/list", params: {} }) + "\n");
    bridge.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 32, method: "tools/list", params: {} }) + "\n");
    await waitFor(() => held.has(31) && held.has(32), 10000, "both pending requests reached the daemon");

    // Simulate the daemon crashing mid-request: every socket dies at once.
    await closeServer();
    await waitFor(
      () => bridge.frames.some((f) => f.id === 31 && f.error) && bridge.frames.some((f) => f.id === 32 && f.error),
      10000,
      "both pending requests get explicit JSON-RPC errors",
    );
    for (const id of [31, 32]) {
      const frame = bridge.frames.find((f) => f.id === id);
      assert.equal(frame?.error?.code, -32603, "pending id " + id + " errors");
      assert.match(String(frame?.error?.message ?? ""), /unreachable|response failed/);
    }
    assert.equal(bridge.frames.filter((f) => f.id === 31).length, 1, "id 31 gets exactly one response");
    assert.equal(recorded.filter((body) => body?.id === 31).length, 1, "id 31 is not replayed");
    assert.equal(recorded.filter((body) => body?.id === 32).length, 1, "id 32 is not replayed");

    const next = await bridge.rpc("tools/list", {});
    assertToolList(next.result?.tools, "next request after the crash: " + bridge.stderr());
    const discovery = readDiscovery(home.dir);
    daemonPid = discovery.pid;
    assert.notEqual(discovery.pid, process.pid, "the next request started a fresh daemon");
    assert.equal(recorded.filter((body) => body?.id === 31).length, 1, "the dead request is never sent to the new daemon");
  } finally {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  }
});

test("start failures back off exponentially and requests fail fast inside the window", { timeout: 60000 }, async (t) => {
  const root = tempDir(t, "ans-bridge-backoff-");
  // A file where HOME should be makes the neutral-dir mkdir and daemon spawn
  // fail on every attempt without actually starting a daemon.
  const fakeHome = join(root.dir, "not-a-directory");
  writeFileSync(fakeHome, "x", "utf8");
  const env = sandboxEnv(fakeHome, join(root.dir, "ans.db"));
  const bridge = spawnBridge(env, root.dir);
  t.after(() => bridge.kill());
  const attempts = (): number =>
    (bridge.stderr().match(/^\[ans-mcp bridge\] could not start shared daemon for domain/gm) ?? []).length;
  try {
    await waitFor(() => attempts() === 1, 5000, "the warm-up start attempt fails");
    assert.match(bridge.stderr(), /attempt 1, next start in 500ms/);

    await sleep(1200);
    const second = await bridge.rpc("tools/list", {}, 41);
    assert.match(String(second.error?.message ?? ""), /attempt 2, next start in 1000ms/);
    assert.equal(attempts(), 2);

    await sleep(2100);
    const third = await bridge.rpc("tools/list", {}, 42);
    assert.match(String(third.error?.message ?? ""), /attempt 3, next start in 2000ms/);
    assert.equal(attempts(), 3);

    const started = Date.now();
    const fast = await bridge.rpc("tools/list", {}, 43);
    assert.match(String(fast.error?.message ?? ""), /waiting before the next start attempt; retry in \d+ms/);
    assert.equal(Date.now() - started < 1000, true, "inside the backoff window the request fails fast");
    assert.equal(attempts(), 3, "no spawn happens inside the backoff window");
  } finally {
    bridge.kill();
  }
});

test("SIGTERM exits the bridge without killing the daemon", { timeout: 120000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows does not deliver POSIX signals to a Node process");
    return;
  }
  const home = tempDir(t, "ans-bridge-sigterm-");
  const project = tempProject(t, "sigterm");
  const dbPath = join(home.dir, "ans.db");
  const env = sandboxEnv(home.dir, dbPath);
  const bridge = spawnBridge(env, project);
  let daemonPid: number | undefined;
  t.after(() => {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  });
  try {
    const list = await handshake(bridge, LEGACY);
    assertToolList(list.result?.tools, "signal test: " + bridge.stderr());
    const discovery = readDiscovery(home.dir);
    daemonPid = discovery.pid;
    bridge.child.kill("SIGTERM");
    const code = await bridge.waitExit(10000);
    assert.equal(code, 143, "SIGTERM exits with 143: " + bridge.stderr());
    assert.equal(isAlive(discovery.pid), true, "the daemon keeps running after the bridge's signal exit");
    const token = readFileSync(join(home.dir, ".ans", "server-token"), "utf8").trim();
    const health = await fetch(discovery.url + "/health", { headers: { Authorization: "Bearer " + token } });
    assert.equal(health.status, 200, "daemon still answers /health after the bridge exits");
    await health.body?.cancel();
  } finally {
    bridge.kill();
    if (daemonPid !== undefined) killPid(daemonPid);
  }
});
