// #1122: per-domain MCP daemon discovery, shared loopback helpers, and the
// daemon bearer priority (`ANS_MCP_KEY > ANS_SERVER_TOKEN > install token`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ansMcpServerRegistryPath } from "../src/ans-paths.js";
import { hostIsLoopback, loopbackUrl, originIsLoopback } from "../src/loopback.js";
import {
  acquireMcpServerLock,
  clearMcpServerRegistry,
  readMcpServerLock,
  readMcpServerRegistry,
  releaseMcpServerLock,
  writeMcpServerRegistry,
  type McpServerLockRecord,
  type McpServerRegistryEntry,
} from "../src/mcp-server-registry.js";
import { hasExplicitMcpBearer, readMcpBearer, resolveMcpDaemonToken, serverTokenPath } from "../src/local-service.js";

function tempHome(tag: string): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-registry-" + tag + "-"));
  return { home, env: { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv };
}

function sampleEntry(domain: string, overrides: Partial<McpServerRegistryEntry> = {}): McpServerRegistryEntry {
  return {
    version: 1,
    url: "http://127.0.0.1:4567",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    buildId: "0.4.0+abcdef12",
    domain,
    host: hostname(),
    instanceId: randomUUID(),
    ...overrides,
  };
}

test("discovery path: ~/.ans/mcp/<domain>.json plus ANS_MCP_SERVER_REGISTRY override", () => {
  const { home, env } = tempHome("path");
  try {
    assert.equal(ansMcpServerRegistryPath(env, "default"), join(home, ".ans", "mcp", "default.json"));
    assert.equal(ansMcpServerRegistryPath(env, "docs"), join(home, ".ans", "mcp", "docs.json"));
    const override = join(home, "custom", "daemon.json");
    assert.equal(
      ansMcpServerRegistryPath({ ...env, ANS_MCP_SERVER_REGISTRY: "  " + override + "  " }, "docs"),
      override,
    );
    assert.equal(
      ansMcpServerRegistryPath({ ...env, ANS_MCP_SERVER_REGISTRY: "   " }, "docs"),
      join(home, ".ans", "mcp", "docs.json"),
    );
    assert.throws(() => ansMcpServerRegistryPath(env, "../escape"), /名字不合法/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("write/read round-trip: normalized origin, 0600 on POSIX, no temp file, unknown fields ignored", () => {
  const { home, env } = tempHome("roundtrip");
  try {
    const entry = sampleEntry("docs");
    const path = writeMcpServerRegistry(entry, env);
    assert.equal(path, join(home, ".ans", "mcp", "docs.json"));
    assert.deepEqual(readMcpServerRegistry(env, "docs"), entry);
    assert.equal(readMcpServerRegistry(env, "default"), null, "a record only answers for its own domain");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).url, "http://127.0.0.1:4567");
    assert.equal(readdirSync(join(home, ".ans", "mcp")).some((name) => name.endsWith(".tmp")), false);
    if (process.platform !== "win32") {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    // Unknown fields stay out of the parsed record.
    const withExtra = { ...entry, token: "must-not-leak", dbPath: "/tmp/x.db" };
    writeFileSync(path, JSON.stringify(withExtra) + "\n", "utf8");
    assert.deepEqual(readMcpServerRegistry(env, "docs"), entry);
    // A non-loopback URL is refused by the writer.
    assert.throws(() => writeMcpServerRegistry(sampleEntry("docs", { url: "http://example.com:4567" }), env), /loopback/);
    // The URL in the file is normalized to an origin even when a path was passed.
    writeMcpServerRegistry(sampleEntry("docs", { url: "http://127.0.0.1:4567/some/path" }), env);
    assert.equal(readMcpServerRegistry(env, "docs")?.url, "http://127.0.0.1:4567");
    // The domain is trimmed the same way the path helper trims it.
    const spacedPath = writeMcpServerRegistry(sampleEntry(" docs "), env);
    assert.equal(spacedPath, join(home, ".ans", "mcp", "docs.json"));
    assert.equal(readMcpServerRegistry(env, " docs ")?.domain, "docs");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "discovery file inherits the owner-only ~/.ans ACL on Windows",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const { home, env } = tempHome("acl");
    try {
      const path = writeMcpServerRegistry(sampleEntry("default"), env);
      const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
      const listed = execFileSync(icacls, [path], { encoding: "utf8", windowsHide: true });
      assert.doesNotMatch(listed, /BUILTIN\\Users|Authenticated Users|Everyone/i, listed);
      assert.match(listed, /SYSTEM/i, listed);
      assert.match(listed, /Administrators/i, listed);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("read rejects corrupt, mismatched, non-loopback and dead-owner records", () => {
  const { home, env } = tempHome("invalid");
  try {
    const path = ansMcpServerRegistryPath(env, "docs");
    mkdirSync(join(home, ".ans", "mcp"), { recursive: true });
    const writeRaw = (value: unknown): void => {
      writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
    };
    const base = sampleEntry("docs");

    writeRaw("{ not json");
    assert.equal(readMcpServerRegistry(env, "docs"), null, "corrupt JSON");
    writeRaw({ ...base, version: 2 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "unknown version");
    writeRaw({ ...base, url: "http://example.com:4567" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "non-loopback URL");
    writeRaw({ ...base, url: "file:///tmp/socket" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "non-http URL");
    writeRaw({ ...base, pid: 0 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "non-positive pid");
    writeRaw({ ...base, pid: -3 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "negative pid");
    writeRaw({ ...base, pid: "123" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "string pid");
    writeRaw({ ...base, pid: 1.5 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "fractional pid");
    writeRaw({ ...base, startedAt: "not-a-date" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "bad ISO timestamp");
    writeRaw({ ...base, buildId: 42 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "bad buildId type");
    writeRaw({ ...base, domain: "default" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "domain must match the file");
    writeRaw({ ...base, host: "another-machine" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "host mismatch");
    writeRaw({ ...base, instanceId: "" });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "empty instanceId");
    writeRaw({ ...base, pid: 2147483646 });
    assert.equal(readMcpServerRegistry(env, "docs"), null, "ESRCH pid is dead");
    writeRaw(base);
    assert.deepEqual(readMcpServerRegistry(env, "docs"), base, "the valid baseline still reads");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("read keeps a record when pid liveness cannot be classified", () => {
  const { home, env } = tempHome("unconfirmable");
  const realKill = process.kill;
  try {
    const entry = sampleEntry("docs");
    writeMcpServerRegistry(entry, env);
    process.kill = ((pid: number, signal?: string | number) => {
      if (signal === 0) {
        throw Object.assign(new Error("probe could not classify this pid"), { code: "ERR_INVALID_ARG_TYPE" });
      }
      return realKill(pid, signal);
    }) as typeof process.kill;
    assert.deepEqual(readMcpServerRegistry(env, "docs"), entry);
  } finally {
    process.kill = realKill;
    rmSync(home, { recursive: true, force: true });
  }
});

test("clear removes only this process's own record and leaves corrupt files alone", () => {
  const { home, env } = tempHome("clear");
  try {
    const path = ansMcpServerRegistryPath(env, "docs");
    writeMcpServerRegistry(sampleEntry("docs"), env);
    clearMcpServerRegistry(env, "docs");
    assert.equal(existsSync(path), false, "own record removed");

    writeFileSync(path, JSON.stringify(sampleEntry("docs", { pid: process.pid + 1 })) + "\n", "utf8");
    clearMcpServerRegistry(env, "docs");
    assert.equal(existsSync(path), true, "another pid's record stays");

    writeMcpServerRegistry(sampleEntry("docs", { host: "another-machine" }), env);
    clearMcpServerRegistry(env, "docs");
    assert.equal(existsSync(path), true, "another host's record stays");

    writeFileSync(path, "{ broken", "utf8");
    clearMcpServerRegistry(env, "docs");
    assert.equal(existsSync(path), true, "corrupt file stays");

    writeFileSync(path, JSON.stringify({ domain: "docs", url: "http://127.0.0.1:1" }), "utf8");
    clearMcpServerRegistry(env, "docs");
    assert.equal(existsSync(path), true, "missing pid stays");

    clearMcpServerRegistry(env, "missing");
    assert.equal(existsSync(path), true);

    const shared = join(home, "custom", "shared.json");
    const sharedEnv = { ...env, ANS_MCP_SERVER_REGISTRY: shared };
    writeMcpServerRegistry(sampleEntry("docs"), sharedEnv);
    clearMcpServerRegistry(sharedEnv, "default");
    assert.equal(existsSync(shared), true, "a shared override file for another domain is not deleted");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("loopback helpers accept bare ::1 and reject non-loopback hosts/origins", () => {
  for (const host of ["127.0.0.1", "127.0.0.1:3001", "localhost", "localhost:3001", "::1", "[::1]", "[::1]:3001"]) {
    assert.equal(hostIsLoopback(host), true, host);
  }
  for (const host of [undefined, "", "127.0.0.2", "evil.example", "evil.example:3001", "[::2]:3001", "localhost:abc"]) {
    assert.equal(hostIsLoopback(host), false, String(host));
  }
  assert.equal(originIsLoopback(undefined), true);
  assert.equal(originIsLoopback(""), true);
  assert.equal(originIsLoopback("http://localhost:5173"), true);
  assert.equal(originIsLoopback("http://[::1]:5173"), true);
  assert.equal(originIsLoopback("http://127.0.0.1:1"), true);
  assert.equal(originIsLoopback("http://evil.example"), false);
  assert.equal(originIsLoopback("null"), false);
  assert.equal(originIsLoopback("file://127.0.0.1"), false);
  assert.equal(originIsLoopback("ftp://localhost"), false);
  assert.equal(originIsLoopback("about:blank"), false);
  assert.equal(originIsLoopback("javascript://127.0.0.1"), false);
  assert.equal(loopbackUrl("http://127.0.0.1:4567/some/path"), "http://127.0.0.1:4567");
  assert.equal(loopbackUrl("http://[::1]:4567"), "http://[::1]:4567");
  assert.equal(loopbackUrl("http://example.com:4567"), null);
});

test("daemon token priority: ANS_MCP_KEY strict override, blanks fall back, never empty", () => {
  const { home, env } = tempHome("token");
  try {
    const withKey = resolveMcpDaemonToken({
      ...env,
      ANS_MCP_KEY: "  mcp-key  ",
      ANS_SERVER_TOKEN: "server-key",
    });
    assert.equal(withKey.token, "mcp-key");
    assert.equal(withKey.generated, false);
    assert.equal(withKey.path, null);
    assert.equal(existsSync(serverTokenPath(env)), false, "strict override does not mint the install token");

    const blankKey = resolveMcpDaemonToken({
      ...env,
      ANS_MCP_KEY: "   ",
      ANS_SERVER_TOKEN: "  server-key  ",
    });
    assert.equal(blankKey.token, "server-key");
    assert.equal(blankKey.generated, false);
    assert.equal(blankKey.path, null);

    const fileToken = resolveMcpDaemonToken({ ...env, ANS_MCP_KEY: "  ", ANS_SERVER_TOKEN: "  " });
    assert.equal(fileToken.generated, true);
    assert.equal(fileToken.path, serverTokenPath(env));
    assert.match(fileToken.token, /^[0-9a-f]{64}$/, "256-bit hex install token");
    assert.equal(readFileSync(serverTokenPath(env), "utf8").trim(), fileToken.token);
    if (process.platform !== "win32") {
      assert.equal(statSync(serverTokenPath(env)).mode & 0o777, 0o600);
    }
    const again = resolveMcpDaemonToken(env);
    assert.equal(again.token, fileToken.token);
    assert.equal(again.generated, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readMcpBearer: client priority is read-only and never creates the token file", () => {
  const { home, env } = tempHome("client-bearer");
  try {
    assert.equal(readMcpBearer({ ...env, ANS_MCP_KEY: "  mcp-key  ", ANS_SERVER_TOKEN: "server-key" }), "mcp-key");
    assert.equal(readMcpBearer({ ...env, ANS_MCP_KEY: "   ", ANS_SERVER_TOKEN: "  server-key  " }), "server-key");
    assert.equal(readMcpBearer({ ...env, ANS_MCP_KEY: "", ANS_SERVER_TOKEN: "   " }), null);
    assert.equal(hasExplicitMcpBearer({ ...env, ANS_MCP_KEY: " mcp-key ", ANS_SERVER_TOKEN: "" }), true);
    assert.equal(hasExplicitMcpBearer({ ...env, ANS_MCP_KEY: "   ", ANS_SERVER_TOKEN: " server-key " }), true);
    assert.equal(hasExplicitMcpBearer({ ...env, ANS_MCP_KEY: "", ANS_SERVER_TOKEN: "   " }), false);
    assert.equal(existsSync(serverTokenPath(env)), false, "readMcpBearer does not create the token file");
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(serverTokenPath(env), "file-token\n");
    assert.equal(readMcpBearer(env), "file-token");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readMcpServerLock: reads the held lock and returns null without touching missing, corrupt or illegal input", () => {
  const { home, env } = tempHome("read-lock");
  try {
    const mcpDir = join(home, ".ans", "mcp");
    const lockPath = ansMcpServerRegistryPath(env, "docs") + ".lock";
    assert.equal(readMcpServerLock(env, "docs"), null, "missing lock reads as null");
    assert.equal(existsSync(mcpDir), false, "reading does not create the discovery directory");
    assert.equal(readMcpServerLock(env, "../escape"), null, "illegal domain reads as null");
    assert.equal(existsSync(mcpDir), false, "illegal domain creates nothing");

    mkdirSync(mcpDir, { recursive: true });
    const record: McpServerLockRecord = {
      pid: process.pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
      instanceId: randomUUID(),
    };
    writeFileSync(lockPath, JSON.stringify(record) + "\n", "utf8");
    assert.deepEqual(readMcpServerLock(env, "docs"), record, "the held lock comes back unchanged");

    writeFileSync(lockPath, "{ broken", "utf8");
    assert.equal(readMcpServerLock(env, "docs"), null, "corrupt JSON reads as null");
    assert.equal(readFileSync(lockPath, "utf8"), "{ broken", "corrupt lock content is left alone");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("singleton lock: atomic acquire, held refusal, own-only release, stale takeover", () => {
  const { home, env } = tempHome("lock");
  try {
    const lockPath = ansMcpServerRegistryPath(env, "docs") + ".lock";
    const record: McpServerLockRecord = {
      pid: process.pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
      instanceId: randomUUID(),
    };
    assert.equal(acquireMcpServerLock(record, env, "docs"), true);
    assert.equal(existsSync(lockPath), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(lockPath).mode & 0o777, 0o600);
    }
    assert.equal(
      acquireMcpServerLock({ ...record, pid: process.pid + 1, instanceId: randomUUID() }, env, "docs"),
      false,
      "a held lock refuses a second starter",
    );
    assert.equal(
      acquireMcpServerLock(record, env, "default"),
      true,
      "another domain has its own lock",
    );
    releaseMcpServerLock({ ...record, instanceId: randomUUID() }, env, "docs");
    assert.equal(existsSync(lockPath), true, "only the holder's instanceId releases the lock");
    releaseMcpServerLock(record, env, "docs");
    assert.equal(existsSync(lockPath), false);
    releaseMcpServerLock(record, env, "default");

    // A live, fresh lock blocks a concurrent starter; a failed /health probe
    // for that pid makes the same lock stale and takeable.
    writeFileSync(lockPath, JSON.stringify({ ...record, instanceId: randomUUID() }) + "\n", "utf8");
    assert.equal(acquireMcpServerLock(record, env, "docs"), false, "a fresh live lock is held");
    const takeover: McpServerLockRecord = { ...record, instanceId: randomUUID() };
    assert.equal(
      acquireMcpServerLock(takeover, env, "docs", { stalePid: record.pid }),
      true,
      "the unhealthy record's pid lets takeover pass the live-pid check",
    );
    releaseMcpServerLock(takeover, env, "docs");

    // Age alone never expires a live holder's lock.
    writeFileSync(
      lockPath,
      JSON.stringify({ ...record, instanceId: randomUUID(), startedAt: new Date(Date.now() - 60_000).toISOString() }) + "\n",
      "utf8",
    );
    assert.equal(acquireMcpServerLock(record, env, "docs"), false, "a live lock is not expired by age");

    writeFileSync(lockPath, JSON.stringify({ ...record, pid: 2147483646 }) + "\n", "utf8");
    assert.equal(acquireMcpServerLock(record, env, "docs"), true, "a dead-owner lock is taken over");
    assert.equal(existsSync(lockPath + ".reap"), false, "the stale-lock reaper claim is cleaned up");
    releaseMcpServerLock(record, env, "docs");

    const reaperPath = lockPath + ".reap";
    writeFileSync(lockPath, JSON.stringify({ ...record, pid: 2147483646 }) + "\n", "utf8");
    writeFileSync(reaperPath, JSON.stringify({ ...record, instanceId: randomUUID() }) + "\n", "utf8");
    assert.equal(acquireMcpServerLock(record, env, "docs"), false, "a fresh live reaper blocks stale takeover");
    writeFileSync(
      reaperPath,
      JSON.stringify({ ...record, instanceId: randomUUID(), startedAt: new Date(Date.now() - 60_000).toISOString() }) + "\n",
      "utf8",
    );
    assert.equal(acquireMcpServerLock(record, env, "docs"), true, "an old reaper claim is replaced");
    assert.equal(existsSync(reaperPath), false, "the reaper claim is removed after takeover");
    releaseMcpServerLock(record, env, "docs");

    writeFileSync(lockPath, JSON.stringify({ ...record, pid: 2147483646 }) + "\n", "utf8");
    writeFileSync(reaperPath, JSON.stringify({ ...record, pid: 2147483646, instanceId: randomUUID() }) + "\n", "utf8");
    assert.equal(acquireMcpServerLock(record, env, "docs"), true, "a dead reaper claim is cleared");
    releaseMcpServerLock(record, env, "docs");

    writeFileSync(lockPath, "{ broken", "utf8");
    assert.equal(acquireMcpServerLock(record, env, "docs"), true, "a corrupt lock is taken over");
    releaseMcpServerLock(record, env, "docs");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
