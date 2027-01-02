import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "collect-mcp-processes.ps1");
const MOCK = path.join(HERE, "collect-mcp-processes-mock.ps1");
const skip = process.platform !== "win32" ? "Windows-only PowerShell measurement script" : false;

function runMockRaw(scenario, extra = "", env) {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", MOCK, "-Scenario", scenario];
  if (extra) args.push("-Extra", extra);
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^ANS_MOCK_/i.test(key)),
  );
  return spawnSync("powershell.exe", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: env ? { ...baseEnv, ...env } : baseEnv,
  });
}

function runMock(scenario, extra = "", env) {
  const res = runMockRaw(scenario, extra, env);
  assert.equal(res.error, undefined, `mock ${scenario} could not spawn powershell.exe: ${res.error}`);
  assert.equal(res.status, 0, `mock ${scenario} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout);
}

function runScript(args, env) {
  return spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

function findBetterSqlite() {
  const candidates = [
    path.join(ROOT, "node_modules", "better-sqlite3"),
    path.join(ROOT, "apps", "cli", "node_modules", "better-sqlite3"),
  ];
  const npmRoot = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm root -g"], { encoding: "utf8" });
  if (npmRoot.status === 0) {
    candidates.push(path.join(npmRoot.stdout.trim(), "@anysearch-cli", "cli", "node_modules", "better-sqlite3"));
  }
  return candidates.find((candidate) => existsSync(path.join(candidate, "package.json"))) ?? null;
}

function makeProcessRecordsDb(dir, rows, withCliRoot = true) {
  const betterSqlite = findBetterSqlite();
  if (!betterSqlite) return null;
  let home = null;
  if (withCliRoot) {
    home = path.join(dir, "home");
    const cliRoot = path.join(home, "npm", "node_modules", "@anysearch-cli", "cli");
    mkdirSync(cliRoot, { recursive: true });
    writeFileSync(path.join(cliRoot, "package.json"), JSON.stringify({ name: "@anysearch-cli/cli" }));
    const bsDir = path.join(cliRoot, "node_modules", "better-sqlite3");
    mkdirSync(path.dirname(bsDir), { recursive: true });
    symlinkSync(betterSqlite, bsDir, "junction");
  }
  const dbPath = path.join(dir, "ans.db");
  const Database = createRequire(import.meta.url)(betterSqlite);
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TABLE process_records (entry TEXT, pid INTEGER, started_at TEXT, ended_at TEXT)");
    const insert = db.prepare("INSERT INTO process_records VALUES (?, ?, ?, ?)");
    for (const row of rows) insert.run(...row);
  } finally {
    db.close();
  }
  return { betterSqlite, home, dbPath };
}

test("phase 0 cmd wrappers count pairs and per-jam memory", { skip }, () => {
  const j = runMock("phase0-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.ansMcpPaired, 2);
  assert.equal(j.anysearch.processCount, 6);
  assert.equal(j.anysearch.perJam.privateMB, 117.5);
  assert.equal(j.repoCommit, "mockcommit");
});

test("phase 1 same-process entry counts mcpEntry and no paired legacy child", { skip }, () => {
  const j = runMock("phase1-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.mcpEntry, 2);
  assert.equal(j.counts.ansMcpPaired, 0);
  assert.equal(j.anysearch.processCount, 4);
  assert.equal(j.anysearch.perJam.privateMB, 69.5);
  assert.deepEqual(j.entries.map((e) => e.kind), ["mcpEntry", "mcpEntry"]);
});

test("single-sample output has no multi-sample metadata", { skip }, () => {
  const j = runMock("phase1-cmd");
  assert.equal(Object.hasOwn(j, "sampleCount"), false);
  assert.equal(Object.hasOwn(j, "samplesRequested"), false);
  assert.equal(Object.hasOwn(j, "sampleErrors"), false);
});

test("phase 0 without cmd wrappers counts direct pairs", { skip }, () => {
  const j = runMock("phase0-nocmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.ansMcpPaired, 2);
  assert.equal(j.anysearch.processCount, 4);
  assert.equal(j.anysearch.perJam.privateMB, 115);
});

test("phase 2b bridge and daemon counts", { skip }, () => {
  const j = runMock("phase2b-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 5);
  assert.equal(j.anysearch.perJam.privateMB, 67.5);
});

test("phase 2b direct bridges and daemon without cmd wrappers", { skip }, () => {
  const j = runMock("phase2b-direct");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
});

test("daemon spawned from the mcp entry script counts as mcpDaemon", { skip }, () => {
  const j = runMock("phase2b-entry-script");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 5);
  assert.equal(j.anysearch.perJam.privateMB, 67.5);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("dev tsx bridge and daemon entry script counts", { skip }, () => {
  const j = runMock("phase2b-dev-tsx");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
});

test("installed cli entry script bridge and daemon count without ans-mcp in the command line", { skip }, () => {
  const j = runMock("phase2b-entry-script-pure");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
  assert.equal(j.bridges.length, 2);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("standalone mcp package entry script counts as bridge and daemon", { skip }, () => {
  const j = runMock("phase2b-mcp-package");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
  assert.equal(j.bridges.length, 2);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("dev built entry script counts as bridge and daemon", { skip }, () => {
  const j = runMock("phase2b-dev-dist");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("ans.cjs mcp --bridge counts as bridge and its entry-script daemon as daemon", { skip }, () => {
  const j = runMock("phase2b-anscjs-bridge");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 0);
  assert.equal(j.counts.ansMcpPaired, 0);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 65);
  assert.equal(j.bridges.length, 2);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("cmd-wrapped ans.cmd mcp --bridge counts as wrapper, bridge, and daemon", { skip }, () => {
  const j = runMock("phase2b-anscjs-bridge-cmd");
  assert.equal(j.n, 1);
  assert.equal(j.counts.cmdWrappers, 1);
  assert.equal(j.counts.ansMcpPaired, 0);
  assert.equal(j.counts.mcpBridge, 1);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 101);
  assert.equal(j.daemons.length, 1);
  assert.equal(j.daemons[0].pid, 301);
});

test("entry script bridge resolves cli root build-info", { skip }, () => {
  const j = runMock("entry-script-root");
  assert.equal(j.n, 1);
  assert.equal(j.counts.mcpBridge, 1);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.buildInfo.version, "1.2.3");
  assert.equal(j.commit, "abc123");
  assert.equal(j.buildInfoError, null);
});

test("direct stdio entry under a cmd wrapper is counted once", { skip }, () => {
  const j = runMock("direct-stdio");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 1);
  assert.equal(j.counts.mcpEntry, 2);
  assert.equal(j.anysearch.processCount, 3);
  assert.equal(j.anysearch.perJam.privateMB, 61.2);
  assert.equal(j.nBreakdown.cmdWrappers, 1);
  assert.equal(j.nBreakdown.directMcpEntry, 1);
});

test("standalone ans-mcp is excluded from anysearch", { skip }, () => {
  const j = runMock("standalone");
  assert.equal(j.n, 0);
  assert.equal(j.counts.ansMcpStandalone, 1);
  assert.equal(j.anysearch.processCount, 0);
  assert.equal(j.anysearch.perJam.privateMB, null);
  assert.equal(j.anysearch.perJam.processCount, null);
});

test("http standalone processes are excluded from anysearch", { skip }, () => {
  const j = runMock("http-standalone");
  assert.equal(j.n, 0);
  assert.equal(j.counts.mcpHttpStandalone, 2);
  assert.equal(j.anysearch.processCount, 0);
  assert.equal(j.anysearch.perJam.privateMB, null);
  assert.equal(j.anysearch.perJam.processCount, null);
});

test("direct ans.cjs bridge counts in directBridge and not ansCjsNotUnderCmd", { skip }, () => {
  const j = runMock("bridge-cjs-direct");
  assert.equal(j.n, 1);
  assert.equal(j.counts.mcpBridge, 1);
  assert.equal(j.nBreakdown.directBridge, 1);
  assert.equal(j.nBreakdown.ansCjsNotUnderCmd, 0);
  assert.equal(j.anysearch.processCount, 1);
});

test("daemon cjs processes are counted as daemons", { skip }, () => {
  const j = runMock("daemon-cjs");
  assert.equal(j.n, 0);
  assert.equal(j.counts.mcpDaemon, 2);
  assert.equal(j.anysearch.processCount, 2);
  assert.equal(j.daemons.length, 2);
  assert.ok(j.daemons.every((d) => d.cmd.includes("--daemon")));
});

test("daemon cmd wrapper is counted in anysearch but not in n", { skip }, () => {
  const j = runMock("daemon-cmd");
  assert.equal(j.n, 0);
  assert.equal(j.counts.daemonCmdWrappers, 1);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 2);
});

test("bridge http cmd wrapper stays in cmdWrappers", { skip }, () => {
  const j = runMock("bridge-http-cmd");
  assert.equal(j.n, 1);
  assert.equal(j.counts.cmdWrappers, 1);
  assert.equal(j.counts.mcpBridge, 1);
  assert.equal(j.anysearch.processCount, 2);
});

test("1mcp substring in paths does not steal anysearch processes", { skip }, () => {
  const j = runMock("oneMcp-false-positive");
  assert.equal(j.counts.oneMcp, 0);
  assert.equal(j.counts.mcpEntry, 4);
  assert.equal(j.n, 4);
  assert.equal(j.anysearch.processCount, 5);
});

test("excluded processes stay out of anysearch", { skip }, () => {
  const j = runMock("excluded");
  assert.equal(j.counts.oneMcp, 1);
  assert.equal(j.counts.contextMode, 1);
  assert.equal(j.counts.pluginServer, 1);
  assert.equal(j.counts.hooks, 1);
  assert.equal(j.counts.mcpDaemon, 0);
  assert.equal(j.anysearch.processCount, 2);
});

test("ports only include listening local addresses", { skip }, () => {
  const j = runMock("ports");
  assert.equal(j.ports.length, 3);
  assert.ok(j.ports.every((line) => !line.includes("ESTABLISHED")));
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:3001") && line.includes("LISTENING")));
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:33333") && line.includes("LISTENING")));
  assert.ok(j.ports.some((line) => line.startsWith("UDP") && line.includes("0.0.0.0:3001")));
});

test("ports from discovery and server.json URLs keep explicit ports", { skip }, () => {
  const j = runMock("ports-url");
  assert.equal(j.discovery.exists, true);
  assert.equal(j.discovery.files[0].url, "localhost:3101");
  assert.equal(j.serverJson.url, "http://localhost:3102");
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:3101") && line.includes("LISTENING")));
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:3102") && line.includes("LISTENING")));
});

test("a failed later sample keeps earlier samples and exits 1", { skip }, () => {
  const res = runMockRaw("sample-failure", "-Samples 2 -IntervalMs 0");
  assert.equal(res.status, 1, res.stderr || res.stdout);
  assert.ok(res.stdout, `sample-failure produced no stdout: ${res.stderr || res.error}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.sampleCount, 1);
  assert.equal(j.samplesRequested, 2);
  assert.equal(j.sampleErrors.length, 1);
  assert.match(j.sampleErrors[0], /sample 2 failed:.*simulated CIM failure/);
});

test("n=0 perJam values are null in single-sample and aggregate output", { skip }, () => {
  const single = runMock("standalone");
  assert.equal(single.anysearch.perJam.privateMB, null);
  assert.equal(single.anysearch.perJam.workingSetMB, null);
  const multi = runMock("standalone", "-Samples 2 -IntervalMs 0");
  assert.equal(multi.sampleCount, 2);
  assert.equal(multi.median.perJamN, null);
  assert.equal(multi.median.anysearch.perJam.privateMB, null);
  assert.equal(multi.median.anysearch.perJam.processCount, null);
});

test("negative numeric option values reach range validation while non-numeric ones report missing value", { skip }, () => {
  const bad = runScript(["-Samples", "-1abc"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /missing value for -Samples/);
  const neg = runScript(["-Samples", "-1"]);
  assert.equal(neg.status, 2);
  assert.match(neg.stderr, /-Samples must be >= 1/);
});

test("multi-sample perJam divides by the first sample n", { skip }, () => {
  const j = runMock("sample-n-change", "-Samples 2 -IntervalMs 0");
  assert.equal(j.sampleCount, 2);
  assert.equal(j.samples[0].n, 2);
  assert.equal(j.samples[1].n, 1);
  assert.equal(j.median.perJamN, 2);
  assert.equal(j.median.anysearch.perJam.privateMB, 52.1);
});

test("multi-sample output has median/min/max and no n inside aggregates", { skip }, () => {
  const j = runMock("phase1-cmd", "-Samples 2 -IntervalMs 0 -N 10");
  assert.equal(j.sampleCount, 2);
  assert.equal(j.samplesRequested, 2);
  assert.equal(j.median.anysearch.perJam.privateMB, 13.9);
  assert.equal(j.median.anysearch.perJam.processCount, 0.4);
  assert.equal(Object.hasOwn(j.median, "n"), false);
  assert.deepEqual(j.sampleErrors, []);
});

test("help goes to stdout and -Json -Help keeps stdout empty", { skip }, () => {
  const help = runScript(["-Help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const jsonHelp = runScript(["-Json", "-Help"]);
  assert.equal(jsonHelp.status, 0);
  assert.equal(jsonHelp.stdout, "");
  assert.match(jsonHelp.stderr, /Usage:/);
});

test("-OutJson refuses ~/.ans and writes UTF-8 without BOM elsewhere", { skip }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-test-"));
  try {
    const home = path.join(dir, "home");
    const ansDir = path.join(home, ".ans");
    mkdirSync(ansDir, { recursive: true });
    const env = { USERPROFILE: home, HOME: home, APPDATA: home };
    const blocked = path.join(ansDir, "collect-mcp-processes-test.json");
    const blockedRes = runScript(["-OutJson", blocked], env);
    assert.equal(blockedRes.status, 2, blockedRes.stderr || blockedRes.stdout);
    assert.match(blockedRes.stderr, /refusing to write inside ~\/\.ans/);
    assert.equal(existsSync(blocked), false);
    assert.equal(existsSync(blocked + ".tmp"), false);
    const out = path.join(dir, "snapshot.json");
    const res = runScript(["-OutJson", out], env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const bytes = readFileSync(out);
    assert.notEqual(bytes[0], 0xef);
    assert.notEqual(bytes[1], 0xbb);
    assert.notEqual(bytes[2], 0xbf);
    const j = JSON.parse(bytes.toString("utf8"));
    assert.equal(typeof j.n, "number");
    assert.equal(existsSync(out + ".tmp"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("-OutJson rejects a junction that resolves inside ~/.ans", { skip }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-junction-"));
  try {
    const home = path.join(dir, "home");
    const ansDir = path.join(home, ".ans");
    mkdirSync(ansDir, { recursive: true });
    const link = path.join(home, "link");
    symlinkSync(ansDir, link, "junction");
    const out = path.join(link, "snapshot.json");
    const res = runScript(["-OutJson", out], { USERPROFILE: home, HOME: home, APPDATA: home });
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.match(res.stderr, /refusing to write inside ~\/\.ans/);
    assert.equal(existsSync(path.join(ansDir, "snapshot.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multiple build-info versions warn in every sample", { skip }, () => {
  const j = runMock("build-info-conflict", "-Samples 2 -IntervalMs 0");
  assert.equal(j.sampleCount, 2);
  assert.equal(j.buildInfo.version, "1.0.0");
  assert.ok(j.warnings.some((w) => w.includes("multiple build-info versions found")));
  assert.ok(j.samples[0].warnings.some((w) => w.includes("multiple build-info versions found")));
  assert.ok(j.samples[1].warnings.some((w) => w.includes("multiple build-info versions found")));
});

test("processRecords reads a temp DB copy and reports open rows", { skip }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-db-"));
  try {
    const setup = makeProcessRecordsDb(dir, [
      ["cli", 1234, "2026-01-01T00:00:00Z", null],
      ["mcp", 5678, "2026-01-01T00:00:00Z", null],
      ["mcp", 5679, "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z"],
    ]);
    if (!setup) {
      t.skip("better-sqlite3 not installed");
      return;
    }
    const res = runScript(["-Json"], { USERPROFILE: setup.home, HOME: setup.home, APPDATA: setup.home, ANS_DB_PATH: setup.dbPath });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const j = JSON.parse(res.stdout);
    assert.equal(j.processRecords.available, true);
    assert.equal(j.processRecords.error, null);
    assert.equal(j.processRecords.mcpOpen, 1);
    assert.equal(j.processRecords.mcpEnded, 1);
    assert.equal(j.processRecords.totalRows, 3);
    assert.equal(j.processRecords.openByEntry.cli, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("processRecords reports quick_check failure on a corrupt temp DB copy", { skip }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-corrupt-"));
  try {
    const rows = [];
    for (let i = 0; i < 2000; i++) rows.push(["cli", i, "2026-01-01T00:00:00Z", null]);
    const setup = makeProcessRecordsDb(dir, rows);
    if (!setup) {
      t.skip("better-sqlite3 not installed");
      return;
    }
    const bytes = readFileSync(setup.dbPath);
    for (let i = 0; i < 64; i++) bytes[8192 + 100 + i] = 0xaa;
    writeFileSync(setup.dbPath, bytes);
    const res = runScript(["-Json"], { USERPROFILE: setup.home, HOME: setup.home, APPDATA: setup.home, ANS_DB_PATH: setup.dbPath });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const j = JSON.parse(res.stdout);
    assert.equal(j.processRecords.available, false);
    assert.match(j.processRecords.error, /quick_check|node query failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cliOpenMatchesAnysearch counts only anysearch processes", { skip }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-cli-open-"));
  try {
    const setup = makeProcessRecordsDb(dir, [
      ["cli", 100, "2026-01-01T00:00:00Z", null],
      ["cli", 101, "2026-01-01T00:00:00Z", null],
      ["cli", 999, "2026-01-01T00:00:00Z", null],
      ["mcp", 102, "2026-01-01T00:00:00Z", null],
    ], false);
    if (!setup) {
      t.skip("better-sqlite3 not installed");
      return;
    }
    const j = runMock("process-records", "", {
      ANS_MOCK_DB: setup.dbPath,
      ANS_MOCK_BETTER_SQLITE: setup.betterSqlite,
      ANS_MOCK_NODE: process.execPath,
    });
    assert.equal(j.processRecords.available, true);
    assert.equal(j.processRecords.cliOpenMatchesAnysearch, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("-OutJson rejects a dangling junction", { skip }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ans-measure-dangling-"));
  try {
    const home = path.join(dir, "home");
    mkdirSync(home, { recursive: true });
    const target = path.join(dir, "target");
    mkdirSync(target);
    const link = path.join(home, "dangling");
    symlinkSync(target, link, "junction");
    rmSync(target, { recursive: true, force: true });
    const out = path.join(link, "snapshot.json");
    const res = runScript(["-OutJson", out], { USERPROFILE: home, HOME: home, APPDATA: home });
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.match(res.stderr, /cannot resolve reparse point/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("script and mock stay ASCII-only", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const mock = readFileSync(MOCK, "utf8");
  for (const [name, text] of [["script", script], ["mock", mock]]) {
    assert.equal(/[^\x00-\x7F]/.test(text), false, `${name} must stay ASCII-only for Windows PowerShell 5.1`);
  }
});
