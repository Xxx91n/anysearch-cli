// #1126 `ans mcp status`: spawn the real MCP entry's read-only subcommand and
// check the external report — discovery file, daemon /health probe, entry=mcp
// process rows, open mcp.* tasks, upgrade admission and pause record — plus the
// promises that it never starts a service, kills anything, mints a token or
// writes the database.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { openTaskRegistry } from "@anysearch-cli/store";
import { writeMcpServerRegistry, type McpServerRegistryEntry } from "@anysearch-cli/store/mcp-server-registry";
import { collectMcpStatus, formatMcpStatus } from "../src/status.js";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(MCP_DIR, "src", "index.ts");
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function tempHome(tag: string): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-status-" + tag + "-"));
  return {
    home,
    cleanup: () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ } },
  };
}

function sandboxEnv(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANS_|ANYSEARCH_|EXA_|TAVILY_)/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.ANS_DB_PATH = join(home, "ans.db");
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function spawnStatus(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, ENTRY, "status"], {
    cwd: MCP_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const done = Promise.withResolvers<number | null>();
  const timer = setTimeout(() => { child.kill(); }, 30000);
  child.once("exit", (code) => {
    clearTimeout(timer);
    done.resolve(code);
  });
  return done.promise.then((code) => ({ code, stdout, stderr }));
}

interface HealthRequest {
  authorization?: string;
  url?: string;
}

async function withFakeHealth(
  handler: (req: HealthRequest) => { status: number; body: string },
  run: (url: string, requests: HealthRequest[]) => Promise<void>,
): Promise<void> {
  const requests: HealthRequest[] = [];
  const server = createServer((req, res) => {
    const entry = { authorization: req.headers.authorization, url: req.url };
    requests.push(entry);
    const reply = handler(entry);
    res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  try {
    await run("http://127.0.0.1:" + port, requests);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

function readColumn(db: Database.Database, sql: string, column: string): string[] {
  return db.prepare(sql).all().map((row) => {
    if (!row || typeof row !== "object" || !(column in row)) return "";
    const value: unknown = row[column];
    return typeof value === "string" ? value : "";
  });
}

function writePauseRecord(home: string, gateId: string): void {
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", ".upgrade-pause.json"), JSON.stringify({
    version: 1,
    gateId,
    gateOpenedAt: "2026-12-30T00:00:00.000Z",
    drainedAt: "2026-12-30T00:01:00.000Z",
    from: { buildId: "old-build", version: "0.4.0", commit: "old", builtAt: "2026-12-29T00:00:00.000Z" },
  }), "utf8");
}

test("ans mcp status reports discovery, /health, entry=mcp rows, open tasks, gate and pause without writing", { timeout: 60000 }, async () => {
  const { home, cleanup } = tempHome("report");
  const dbPath = join(home, "ans.db");
  const env = sandboxEnv(home, { ANS_DB_PATH: dbPath, ANS_SERVER_TOKEN: "status-token" });
  const instanceId = randomUUID();
  let gateId = "";
  const registry = openTaskRegistry(dbPath);
  try {
    registry.registerProcess({ entry: "mcp", build: "build-mcp" });
    registry.registerProcess({ entry: "cli" });
    registry.registerTask({ kind: "mcp.recall_memory", role: "business", entry: "mcp" });
    registry.registerTask({ kind: "query_knowledge", role: "business", entry: "cli" });
    gateId = registry.openGate({ note: "status test" }).gateId;
  } finally {
    // Close the setup connection only; the rows stay open on purpose.
    registry.close();
  }
  writePauseRecord(home, gateId);
  try {
    await withFakeHealth(
      (req) => {
        assert.equal(req.url, "/health");
        assert.equal(req.authorization, "Bearer status-token");
        return {
          status: 200,
          body: JSON.stringify({
            status: "ok",
            server: "anysearch-mcp",
            version: "1.2.3",
            buildId: "build-mcp",
            commit: "abc123",
            builtAt: "2026-12-30T00:00:00.000Z",
            pid: process.pid,
            startedAt: "2026-12-30T00:00:00.000Z",
            instanceId,
            domain: "default",
            dbPath: "/secret/ans.db",
          }),
        };
      },
      async (url) => {
        const entry: McpServerRegistryEntry = {
          version: 1,
          url,
          pid: process.pid,
          startedAt: "2026-12-30T00:00:00.000Z",
          buildId: "build-mcp",
          domain: "default",
          host: hostname(),
          instanceId,
        };
        writeMcpServerRegistry(entry, env);

        const result = await spawnStatus(env);
        assert.equal(result.code, 0, result.stderr || result.stdout);
        const out = result.stdout;
        assert.match(out, /ans mcp status（领域 default）/);
        assert.ok(out.includes(join(home, ".ans", "mcp", "default.json")), out);
        assert.ok(out.includes(url), out);
        assert.match(out, /\/health：ok/);
        assert.match(out, /version 1\.2\.3/);
        assert.match(out, /instanceId 一致/);
        assert.match(out, /entry=mcp 进程行：1 条/);
        assert.ok(out.includes("build build-mcp"), out);
        assert.match(out, /本机活着/);
        assert.match(out, /未收尾的 mcp\.\* 任务：1 条/);
        assert.ok(out.includes("mcp.recall_memory"), out);
        assert.equal(out.includes("pid " + process.pid + "（本机活着），build build-mcp"), true, out);
        assert.match(out, /升级准入：关闭（[^）]*本机活着/);
        assert.ok(out.includes(gateId), out);
        assert.match(out, /暂停记录：有/);
        assert.match(out, /当时 build old-build/);
        assert.equal(out.includes("/secret/ans.db"), false, "the report does not echo arbitrary /health fields");

        assert.equal(existsSync(join(home, ".ans", "server-token")), false, "status never mints a token file");
        const db = new Database(dbPath, { readonly: true });
        try {
          const entries = readColumn(db, "SELECT DISTINCT entry FROM process_records ORDER BY entry", "entry");
          assert.deepEqual(entries, ["cli", "mcp"], "status writes no process row of its own");
          const taskKinds = readColumn(db, "SELECT kind FROM task_records ORDER BY kind", "kind");
          assert.deepEqual(taskKinds, ["mcp.recall_memory", "query_knowledge"], "status writes no task row");
          const gate = db.prepare("SELECT gate_id AS gateId FROM upgrade_gate WHERE id = 1").get();
          assert.equal(gate && typeof gate === "object" && "gateId" in gate ? gate.gateId : undefined, gateId,
            "status leaves the gate untouched");
        } finally {
          db.close();
        }
      },
    );
  } finally {
    cleanup();
  }
});

test("ans mcp status on a fresh home creates no DB, token, or discovery and reports everything absent", { timeout: 60000 }, async () => {
  const { home, cleanup } = tempHome("fresh");
  const dbPath = join(home, "ans.db");
  try {
    const result = await spawnStatus(sandboxEnv(home, { ANS_DB_PATH: dbPath }));
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const out = result.stdout;
    assert.match(out, /没有发现记录/);
    assert.match(out, /\/health：没有可用的发现记录，未探测/);
    assert.match(out, /进程登记库：.*（还没有/);
    assert.match(out, /entry=mcp 进程行：0 条/);
    assert.match(out, /未收尾的 mcp\.\* 任务：0 条/);
    assert.match(out, /升级准入：开/);
    assert.match(out, /暂停记录：无/);
    assert.equal(existsSync(dbPath), false, "status must not create the registry DB");
    assert.equal(existsSync(join(home, ".ans", "server-token")), false, "status must not create a token");
    assert.equal(existsSync(join(home, ".ans", "mcp", "default.json")), false, "status must not write discovery");
  } finally {
    cleanup();
  }
});

test("ans mcp status keeps reporting when ANS_DOMAIN is not a legal domain name", { timeout: 60000 }, async () => {
  const { home, cleanup } = tempHome("bad-domain");
  const dbPath = join(home, "ans.db");
  try {
    const result = await spawnStatus(sandboxEnv(home, { ANS_DB_PATH: dbPath, ANS_DOMAIN: "a/b" }));
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const out = result.stdout;
    assert.match(out, /ans mcp status（领域名不合法）/);
    assert.match(out, /发现文件：没读（领域名不合法/);
    assert.match(out, /\/health：领域名不合法，没探/);
    assert.match(out, /进程登记库：没读（领域名不合法）/);
    assert.doesNotMatch(out, /entry=mcp 进程行/);
    assert.match(out, /暂停记录：无/);
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(join(home, ".ans", "server-token")), false);

    const report = await collectMcpStatus(sandboxEnv(home, { ANS_DB_PATH: dbPath, ANS_DOMAIN: "a/b" }));
    assert.match(report.domainError ?? "", /领域名不合法/);
    assert.equal(report.dbError, null);
    assert.deepEqual(report.processes, []);
    assert.deepEqual(report.tasks, []);
    assert.equal(report.gate, null);
  } finally {
    cleanup();
  }
});

test("ans mcp status rejects a health reply whose identity does not match the discovery record", async () => {
  const { home, cleanup } = tempHome("mismatch");
  const env = sandboxEnv(home, { ANS_SERVER_TOKEN: "status-token" });
  const instanceId = randomUUID();
  try {
    for (const wrong of [{ instanceId: randomUUID(), domain: "default" }, { instanceId, domain: "other" }]) {
      await withFakeHealth(
        () => ({
          status: 200,
          body: JSON.stringify({
            status: "ok",
            server: "anysearch-mcp",
            version: "1.2.3",
            buildId: "build-mcp",
            pid: process.pid,
            instanceId: wrong.instanceId,
            domain: wrong.domain,
          }),
        }),
        async (url) => {
          writeMcpServerRegistry({
            version: 1,
            url,
            pid: process.pid,
            startedAt: "2026-12-30T00:00:00.000Z",
            buildId: "build-mcp",
            domain: "default",
            host: hostname(),
            instanceId,
          }, env);
          const report = await collectMcpStatus(env);
          assert.equal(report.health?.ok, false);
          const text = formatMcpStatus(report);
          assert.doesNotMatch(text, /\/health：ok/);
          assert.match(text, /\/health：发现记录和 \/health 对不上：/);
        },
      );
    }
  } finally {
    cleanup();
  }
});

test("ans mcp status says the registry was not read when the DB cannot be opened", { timeout: 60000 }, async () => {
  const { home, cleanup } = tempHome("bad-db");
  const dbPath = join(home, "ans.db");
  writeFileSync(dbPath, "this is not a sqlite database");
  try {
    const result = await spawnStatus(sandboxEnv(home, { ANS_DB_PATH: dbPath }));
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const out = result.stdout;
    assert.match(out, /进程登记库读不了：/);
    assert.match(out, /entry=mcp 进程行：没读（库读不了）/);
    assert.match(out, /未收尾的 mcp\.\* 任务：没读（库读不了）/);
    assert.match(out, /升级准入：没读（库读不了）/);
    assert.doesNotMatch(out, /升级准入：开/);
    assert.doesNotMatch(out, /entry=mcp 进程行：0 条/);
  } finally {
    cleanup();
  }
});

test("ans mcp status classifies unhealthy /health replies", async () => {
  const { home, cleanup } = tempHome("unhealthy");
  const env = sandboxEnv(home, { ANS_SERVER_TOKEN: "status-token" });
  const instanceId = randomUUID();
  let reply = { status: 500, body: JSON.stringify({ error: "boom" }) };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  try {
    const url = "http://127.0.0.1:" + port;
    writeMcpServerRegistry({
      version: 1, url, pid: process.pid, startedAt: "2026-12-30T00:00:00.000Z",
      buildId: null, domain: "default", host: hostname(), instanceId,
    }, env);
    const healthy = JSON.stringify({
      status: "ok", server: "anysearch-mcp", version: "1", buildId: null,
      pid: process.pid, instanceId, domain: "default",
    });
    const cases: Array<{ reply: { status: number; body: string }; reason: RegExp }> = [
      { reply: { status: 500, body: "{}" }, reason: /HTTP 500/ },
      { reply: { status: 403, body: "{}" }, reason: /HTTP 403/ },
      { reply: { status: 200, body: "{bad json" }, reason: /回包不是合法 JSON/ },
      { reply: { status: 200, body: JSON.stringify({ status: "ok", server: "other" }) }, reason: /不是 anysearch-mcp/ },
      { reply: { status: 200, body: healthy }, reason: /^$/ },
    ];
    for (const item of cases) {
      reply = item.reply;
      const report = await collectMcpStatus(env);
      assert.equal(report.health?.ok, item.reason.source === "^$");
      if (item.reason.source !== "^$") {
        assert.match(report.health?.ok === false ? report.health.reason : "", item.reason);
      }
    }
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    cleanup();
  }
});

test("formatMcpStatus strips control chars and line separators from report fields", async () => {
  const { home, cleanup } = tempHome("control");
  try {
    const report = await collectMcpStatus(sandboxEnv(home));
    report.gate = {
      gateId: "gate\nfake",
      openedAt: "now",
      openedByPid: 1,
      openedByHost: "host\u2028evil",
      note: "\x1b[31mred\r\nnext",
      ownerState: "alive",
    };
    const text = formatMcpStatus(report);
    assert.equal(text.includes("\x1b"), false);
    assert.equal(text.includes("\u2028"), false);
    assert.equal(text.includes("gate\nfake"), false);
    assert.equal(text.split("\n").filter((line) => line.startsWith("升级准入：")).length, 1);
  } finally {
    cleanup();
  }
});

test("ans mcp status reports a corrupt discovery file and a 401 /health without creating anything", { timeout: 60000 }, async () => {
  const { home, cleanup } = tempHome("corrupt");
  const dbPath = join(home, "ans.db");
  const env = sandboxEnv(home, { ANS_DB_PATH: dbPath, ANS_SERVER_TOKEN: "wrong-token" });
  mkdirSync(join(home, ".ans", "mcp"), { recursive: true });
  writeFileSync(join(home, ".ans", "mcp", "default.json"), "{not json", "utf8");
  try {
    const corrupt = await spawnStatus(env);
    assert.equal(corrupt.code, 0, corrupt.stderr || corrupt.stdout);
    assert.match(corrupt.stdout, /文件在，但没有可用的记录/);
    assert.match(corrupt.stdout, /\/health：没有可用的发现记录，未探测/);
    assert.equal(existsSync(dbPath), false);

    const instanceId = randomUUID();
    await withFakeHealth(
      () => ({ status: 401, body: JSON.stringify({ error: "unauthorized" }) }),
      async (url, requests) => {
        const entry: McpServerRegistryEntry = {
          version: 1,
          url,
          pid: process.pid,
          startedAt: "2026-12-30T00:00:00.000Z",
          buildId: null,
          domain: "default",
          host: hostname(),
          instanceId,
        };
        writeMcpServerRegistry(entry, env);
        const noToken = await spawnStatus(sandboxEnv(home, { ANS_DB_PATH: dbPath }));
        assert.equal(noToken.code, 0, noToken.stderr || noToken.stdout);
        assert.match(noToken.stdout, /\/health：没有可用的令牌，未探测/);
        assert.equal(requests.length, 0, "without a token status does not probe /health");
        assert.equal(existsSync(join(home, ".ans", "server-token")), false);

        const denied = await spawnStatus(env);
        assert.equal(denied.code, 0, denied.stderr || denied.stdout);
        assert.match(denied.stdout, /\/health：HTTP 401：令牌被拒/);
        assert.equal(requests.length, 1);
        assert.equal(existsSync(join(home, ".ans", "server-token")), false);
      },
    );
  } finally {
    cleanup();
  }
});
