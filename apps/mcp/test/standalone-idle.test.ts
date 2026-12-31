// 独立 HTTP 默认 30 分钟空闲退出；进程内测试用 startStandaloneHttp + mock engine，
// 子进程测试核对真实入口的退出码、stderr 和 process_records。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { BUILD_INFO_SCHEMA, pendingTeardowns } from "@anysearch-cli/store";
import { createHttpIdleControl } from "../src/http-idle.js";
import { startStandaloneHttp } from "../src/http-standalone.js";
import { createMcpToolState } from "../src/tool-state.js";
import { createMockEngine } from "./helpers/mock-engine.js";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(MCP_DIR, "src", "index.ts");

function tempHome(tag: string): { home: string; dbPath: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-standalone-idle-" + tag + "-"));
  return {
    home,
    dbPath: join(home, "ans.db"),
    cleanup: () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ } },
  };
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

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    probe.close((error) => error ? reject(error) : resolve(port));
  });
  return promise;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForReady(child: ChildProcess, stderr: () => string, pattern: RegExp, timeoutMs = 60000): Promise<RegExpExecArray> {
  const { promise, resolve, reject } = Promise.withResolvers<RegExpExecArray>();
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    reject(new Error("entry did not become ready: " + stderr().slice(-600)));
  }, timeoutMs);
  const check = (): void => {
    if (settled) return;
    const match = pattern.exec(stderr());
    if (!match) return;
    settled = true;
    clearTimeout(timer);
    resolve(match);
  };
  child.stderr?.on("data", check);
  child.once("exit", (code, signal) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(new Error("entry exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr().slice(-600)));
  });
  check();
  return promise;
}

function waitForExit(child: ChildProcess, timeoutMs = 30000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  if (child.exitCode !== null || child.signalCode !== null) {
    resolve({ code: child.exitCode, signal: child.signalCode });
    return promise;
  }
  const timer = setTimeout(() => { child.kill(); }, timeoutMs);
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal });
  });
  return promise;
}

function processRows(dbPath: string): Array<{ pid: number; entry: string; endedAt: string | null }> {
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

function writeBuildFile(file: string, version: string, commit: string): void {
  writeFileSync(file, JSON.stringify({
    schema: BUILD_INFO_SCHEMA,
    packageName: "@anysearch-cli/cli",
    version,
    commit,
    dirty: false,
    builtAt: "2026-12-30T00:00:00.000Z",
  }) + "\n", "utf8");
}

test("createHttpIdleControl defaults to 30 minutes and honors explicit ANS_MCP_IDLE_MS", () => {
  const base = { HOME: tmpdir(), USERPROFILE: tmpdir() } as NodeJS.ProcessEnv;
  const buildInfoFile = join(tmpdir(), "ans-mcp-missing-build-info.json");
  const control = (extra: Record<string, string> = {}) =>
    createHttpIdleControl({
      engine: createMockEngine() as never,
      env: { ...base, ...extra },
      warn: () => {},
      buildStamp: { file: buildInfoFile, info: null, buildId: null },
    });
  assert.equal(control().idleMs, 1_800_000);
  assert.equal(control({ ANS_MCP_IDLE_MS: "0" }).idleMs, 0, "0 disables");
  assert.equal(control({ ANS_MCP_IDLE_MS: "600" }).idleMs, 600, "an explicit window wins");
});

test("standalone idle exit closes the server, ends the record and exits 0", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("in-process");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "150" } as NodeJS.ProcessEnv;
  const events: string[] = [];
  let teardownsAtExit = -1;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env,
    warn: () => {},
    idleExit: {
      endProcessRecord: () => { events.push("endRecord"); },
      exit: (code) => {
        events.push("exit");
        teardownsAtExit = pendingTeardowns();
        resolveExit(code);
      },
    },
  });
  try {
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(teardownsAtExit, 0, "pendingTeardowns() === 0 before exit(0)");
    assert.deepEqual(events, ["endRecord", "exit"]);
    assert.equal(handle.server.listening, false);
    assert.equal(existsSync(join(home, ".ans", "mcp", "default.json")), false, "standalone never publishes discovery");
  } finally {
    await handle.close();
  }
});

test("standalone close removes the server error handler", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("close-error");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "0" } as NodeJS.ProcessEnv;
  const fatal: unknown[] = [];
  const handle = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env,
    warn: () => {},
    fatal: (error) => fatal.push(error),
  });
  await handle.close();
  let afterClose = 0;
  handle.server.on("error", () => { afterClose += 1; });
  handle.server.emit("error", new Error("after close boom"));
  assert.equal(afterClose, 1);
  assert.equal(fatal.length, 0, "close() removes the standalone server error handler");
});

test("standalone /health does not reset the idle countdown", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("health");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "350" } as NodeJS.ProcessEnv;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env,
    warn: () => {},
    idleExit: { endProcessRecord: () => {}, exit: (code) => resolveExit(code) },
  });
  try {
    const started = Date.now();
    let polls = 0;
    while (Date.now() - started < 5000) {
      if (!handle.server.listening) break;
      try {
        const response = await fetch("http://127.0.0.1:" + handle.port + "/health");
        assert.equal(response.status, 200);
        await response.body?.cancel();
        polls += 1;
      } catch {
        // The server may close between the liveness check and the fetch.
      }
      await delay(50);
    }
    const code = await exited;
    assert.equal(code, 0);
    assert.ok(polls >= 2, "health was polled during the window (polls=" + polls + ")");
  } finally {
    await handle.close();
  }
});

test("standalone in-flight /mcp request blocks idle exit and the countdown restarts after it finishes", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("busy");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "300" } as NodeJS.ProcessEnv;
  let exitedAt: number | undefined;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env,
    warn: () => {},
    idleExit: { endProcessRecord: () => {}, exit: (code) => { exitedAt = Date.now(); resolveExit(code); } },
  });
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const req = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
    const respond = new Promise<IncomingMessage>((resolve, reject) => {
      req.once("response", resolve);
      req.once("error", reject);
    });
    req.write(body.slice(0, 4));
    await delay(800);
    assert.equal(exitedAt, undefined, "no idle exit while the /mcp request is in flight");
    req.end(body.slice(4));
    const res = await respond;
    await new Promise<void>((resolve) => {
      res.resume();
      res.once("end", () => resolve());
    });
    assert.equal(res.statusCode, 200);
    const finishedAt = Date.now();
    const code = await exited;
    assert.equal(code, 0);
    assert.ok(exitedAt! - finishedAt >= 150, "the countdown restarted after the request finished");
  } finally {
    await handle.close();
  }
});

test("standalone ANS_MCP_IDLE_MS=0 disables idle exit and an invalid value falls back to 30 minutes", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("disabled");
  t.after(cleanup);
  let disabledExited = false;
  const disabled = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env: { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "0" } as NodeJS.ProcessEnv,
    warn: () => {},
    idleExit: { endProcessRecord: () => {}, exit: () => { disabledExited = true; } },
  });
  try {
    await delay(500);
    assert.equal(disabledExited, false, "0 disables idle exit");
    assert.equal(disabled.server.listening, true);
  } finally {
    await disabled.close();
  }

  const warnings: string[] = [];
  let invalidExited = false;
  const invalid = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env: { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "abc" } as NodeJS.ProcessEnv,
    warn: (line) => warnings.push(line),
    idleExit: { endProcessRecord: () => {}, exit: () => { invalidExited = true; } },
  });
  try {
    await delay(500);
    assert.equal(invalidExited, false, "invalid value falls back to the 30-minute default");
    assert.equal(invalid.server.listening, true);
    assert.equal(warnings.filter((line) => /ANS_MCP_IDLE_MS=abc/.test(line)).length, 1);
    assert.match(warnings.join("\n"), /using 1800000ms/);
  } finally {
    await invalid.close();
  }
});

test("standalone idle exits when a different valid build appears on disk", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("build-switch");
  t.after(cleanup);
  const buildFile = join(home, "build-info.json");
  writeBuildFile(buildFile, "0.4.0", "aaaaaaaa");
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120" } as NodeJS.ProcessEnv;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startStandaloneHttp(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    env,
    warn: () => {},
    buildInfoFile: buildFile,
    idleExit: { endProcessRecord: () => {}, exit: (code) => resolveExit(code) },
  });
  try {
    writeBuildFile(buildFile, "0.5.0", "bbbbbbbb");
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(handle.server.listening, false);
  } finally {
    await handle.close();
  }
});

test("real standalone HTTP entry idle-exits with code 0 and ends its process row", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("entry");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "600" });
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, "--transport", "http", "--port", String(port)], {
    cwd: MCP_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  try {
    await waitForReady(child, () => stderr, /HTTP transport on port (\d+)/);
    assert.equal(existsSync(join(home, ".ans", "mcp", "default.json")), false, "standalone publishes no discovery record");
    const result = await waitForExit(child, 30000);
    assert.equal(result.code, 0, "idle exit uses exit code 0: " + stderr);
    assert.equal(result.signal, null);
    const rows = processRows(dbPath);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.pid, child.pid);
    assert.equal(rows[0]!.entry, "mcp");
    assert.equal(typeof rows[0]!.endedAt, "string", "the process row is ended on idle exit");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

test("stdio transport does not enable idle exit", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("stdio");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "300" });
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY], {
    cwd: MCP_DIR,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  try {
    await waitForReady(child, () => stderr, /stdio transport ready/);
    await delay(900);
    assert.equal(child.exitCode, null, "stdio stays alive despite ANS_MCP_IDLE_MS: " + stderr);
    assert.equal(child.signalCode, null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});
