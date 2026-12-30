// #305: the MCP recall fallback names its project.
//
// The plugin server owns the project index, so MCP must send the explicit
// project root instead of opening a second database handle. These tests use a
// local stand-in for the plugin server and assert the request body plus the
// unknown-project report; the plugin server's own scoping is covered by
// apps/plugin/test/project-scope.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { recallProjectIndex, resolveRecallProjects } from "../src/project-index.js";
import { captureHostEnv, makeHostEnv, type CompositionResult } from "@anysearch-cli/kernel";
import { registerRecallMemory } from "../src/tools/recall-memory.tool.js";
import { allowlistHome } from "./helpers/recall-fixtures.js";
import { samePath } from "@anysearch-cli/store";

function project(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ans-mcp-scope-" + tag + "-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  return dir;
}

interface FakePluginServerOptions {
  status?: number;
  /** Overrides the JSON body sent for this reply. */
  body?: string;
  /** Delay the reply; the recall fallback aborts after 3 s. */
  delayMs?: number;
}

async function fakePluginServer(
  hitsOrOptions: unknown[] | FakePluginServerOptions = [],
): Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const options: FakePluginServerOptions = Array.isArray(hitsOrOptions) ? { body: JSON.stringify({ hits: hitsOrOptions }) } : hitsOrOptions;
  const bodies: Array<Record<string, unknown>> = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { bodies.push({}); }
      const send = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(options.status ?? 200, { "content-type": "application/json" });
        res.end(options.body ?? JSON.stringify({ hits: [] }));
      };
      if (options.delayMs !== undefined && options.delayMs > 0) {
        const timer = setTimeout(send, options.delayMs);
        res.once("close", () => clearTimeout(timer));
      } else {
        send();
      }
    });
  });
  const listening = Promise.withResolvers<void>();
  srv.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = srv.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: "http://127.0.0.1:" + port,
    bodies,
    close: () => {
      const closed = Promise.withResolvers<void>();
      srv.close(() => closed.resolve());
      return closed.promise;
    },
  };
}

/** A released loopback port: connecting to it fails. */
async function deadPortUrl(): Promise<string> {
  const probe = createTcpServer();
  const listening = Promise.withResolvers<void>();
  probe.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = probe.address();
  const port = address && typeof address === "object" ? address.port : 0;
  const closed = Promise.withResolvers<void>();
  probe.close(() => closed.resolve());
  await closed.promise;
  return "http://127.0.0.1:" + port;
}

function isolatedEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

interface RecallToolResult {
  isError?: boolean;
  content: Array<{ text: string }>;
}

function recallToolWithInternalHit(env: NodeJS.ProcessEnv, cwd: string): (args: unknown) => Promise<RecallToolResult> {
  const handlers: Record<string, (args: unknown) => Promise<RecallToolResult>> = {};
  const engine = {
    host: makeHostEnv({ env, cwd }),
    store: {
      searchMemory: async () => [
        { role: "user", content: "INTERNAL-ARCHIVE-HIT", rank: 1, sessionId: "s1", rowid: 7 },
      ],
    },
    observation: {
      recordOperation: async (_options: unknown, callback: (span: unknown) => unknown) => callback({}),
    },
  };
  registerRecallMemory({
    registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<RecallToolResult>) => {
      handlers[name] = handler;
    },
  } as unknown as Parameters<typeof registerRecallMemory>[0], engine as unknown as CompositionResult);
  const handler = handlers.recall_memory;
  if (!handler) throw new Error("recall_memory was not registered");
  return handler;
}

interface RecallBody {
  internal: Array<{ content: string }>;
  hitsCount: number;
  projectIndex: unknown[];
  projectIndexNote?: string;
}

function parseRecallResult(result: RecallToolResult): RecallBody {
  assert.notEqual(result.isError, true, "degradation must not turn into isError");
  return JSON.parse(result.content[0]!.text) as RecallBody;
}

function assertNoServiceWrites(home: string): void {
  assert.equal(existsSync(join(home, ".ans", "project-index.db")), false, "must not write project-index.db");
  assert.equal(existsSync(join(home, ".ans", "server-token")), false, "must not mint a plugin server token");
  assert.equal(existsSync(join(home, ".ans", "server.json")), false, "must not write the plugin server registry");
  assert.equal(existsSync(join(home, ".ans", "ans.db")), false, "must not register or start a plugin server process");
}

test("recall fallback sends the current project and parses the hits", async () => {
  const current = project("current");
  const other = project("other");
  const home = allowlistHome([other]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_SERVER_URL: undefined,
    ANS_SERVER_TOKEN: undefined,
  };
  const previous = { cwd: process.cwd() };
  const server = await fakePluginServer([
    { title: "Knicks win 2026 NBA Finals", url: "https://www.nba.com/news/x", snippet: "New York beat San Antonio", source: "tavily", rank: 1, createdAt: "now", projectPath: realpathSync(current) },
  ]);
  process.chdir(current);
  try {
    env.ANS_SERVER_URL = server.url;
    env.ANS_SERVER_TOKEN = "mcp-scope-token";
    const single = await recallProjectIndex("Knicks Finals", 3, [], env, process.cwd());
    assert.equal(single.hits.length, 1);
    assert.equal(single.hits[0]!.title, "Knicks win 2026 NBA Finals");
    assert.equal(server.bodies[0]!.projectPath, realpathSync(current), "one project is the default scope");
    assert.deepEqual(single.projects, [realpathSync(current)]);

    const cross = await recallProjectIndex("Knicks Finals", 3, [other], env, process.cwd());
    assert.deepEqual(
      server.bodies[1]!.projects,
      [realpathSync(other)],
      "an explicit projectPaths list replaces the current project instead of adding to it",
    );
    assert.equal(cross.projects.length, 1);
  } finally {
    process.chdir(previous.cwd);
    await server.close();
    rmSync(current, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall degradation 6: dead plugin server port keeps the archive hit and says project index unavailable", async () => {
  const current = project("degrade-6");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-degrade-6-"));
  const url = await deadPortUrl();
  const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: url });
  try {
    const recall = recallToolWithInternalHit(env, current);
    const result = await recall({ query: "q", limit: 5 });
    const body = parseRecallResult(result);
    assert.equal(body.internal.length, 1, "the internal archive hit still comes back");
    assert.equal(body.internal[0]!.content, "INTERNAL-ARCHIVE-HIT");
    assert.equal(body.hitsCount, 1);
    assert.deepEqual(body.projectIndex, []);
    assert.match(body.projectIndexNote ?? "", /^project index unavailable: .+/);
    assertNoServiceWrites(home);
  } finally {
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall degradation 7: non-2xx plugin server answers say HTTP <status>", async () => {
  const current = project("degrade-7");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-degrade-7-"));
  try {
    for (const status of [500, 401]) {
      const server = await fakePluginServer({ status, body: JSON.stringify({ error: "no" }) });
      try {
        const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: server.url });
        const result = await recallToolWithInternalHit(env, current)({ query: "q", limit: 5 });
        const body = parseRecallResult(result);
        assert.equal(body.internal[0]!.content, "INTERNAL-ARCHIVE-HIT");
        assert.equal(body.hitsCount, 1);
        assert.deepEqual(body.projectIndex, []);
        assert.equal(body.projectIndexNote, "project index unavailable: plugin server returned HTTP " + status);
        assert.equal(server.bodies.length, 1, "the fallback sent one /recall request");
        assertNoServiceWrites(home);
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall degradation 8: fetch timeout and bad JSON both report the error message", async () => {
  const current = project("degrade-8");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-degrade-8-"));
  try {
    const badJson = await fakePluginServer({ status: 200, body: "{not json" });
    try {
      const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: badJson.url });
      const result = await recallToolWithInternalHit(env, current)({ query: "q", limit: 5 });
      const body = parseRecallResult(result);
      assert.equal(body.internal[0]!.content, "INTERNAL-ARCHIVE-HIT");
      assert.equal(body.hitsCount, 1);
      assert.deepEqual(body.projectIndex, []);
      assert.match(body.projectIndexNote ?? "", /^project index unavailable: .*JSON/i);
      assertNoServiceWrites(home);
    } finally {
      await badJson.close();
    }

    const slow = await fakePluginServer({ status: 200, delayMs: 3500 });
    try {
      const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: slow.url });
      const startedAt = Date.now();
      const result = await recallToolWithInternalHit(env, current)({ query: "q", limit: 5 });
      const elapsed = Date.now() - startedAt;
      const body = parseRecallResult(result);
      assert.equal(body.internal[0]!.content, "INTERNAL-ARCHIVE-HIT");
      assert.equal(body.hitsCount, 1);
      assert.deepEqual(body.projectIndex, []);
      assert.match(body.projectIndexNote ?? "", /^project index unavailable: .*(abort|timeout)/i);
      assert.ok(elapsed < 4500, "the 3 s fallback timeout bounds the call; took " + elapsed + " ms");
      assertNoServiceWrites(home);
    } finally {
      await slow.close();
    }
  } finally {
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall degradation 9: malformed hits are silently dropped with no note", async () => {
  const current = project("degrade-9");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-degrade-9-"));
  try {
    for (const replies of [
      { body: JSON.stringify({ hits: "not-an-array" }) },
      { body: JSON.stringify({ hits: [{ title: 123, url: "https://x" }, { url: "no-title" }, null] }) },
    ]) {
      const server = await fakePluginServer({ status: 200, ...replies });
      try {
        const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: server.url });
        const result = await recallToolWithInternalHit(env, current)({ query: "q", limit: 5 });
        const body = parseRecallResult(result);
        assert.equal(body.internal[0]!.content, "INTERNAL-ARCHIVE-HIT");
        assert.equal(body.hitsCount, 1);
        assert.deepEqual(body.projectIndex, []);
        assert.equal(body.projectIndexNote, undefined, "malformed hits are not a failure note");
        assertNoServiceWrites(home);
      } finally {
        await server.close();
      }
    }

    const mixed = await fakePluginServer([{
      title: "kept hit",
      url: "https://kept.example/x",
      snippet: "ok",
      source: "tavily",
      rank: 1,
      createdAt: "now",
    }, { title: null, url: "https://bad.example" }, null]);
    try {
      const env = isolatedEnv(home, { ANS_SERVER_TOKEN: "degrade-token", ANS_SERVER_URL: mixed.url });
      const result = await recallToolWithInternalHit(env, current)({ query: "q", limit: 5 });
      const body = parseRecallResult(result);
      assert.equal(body.projectIndex.length, 1);
      const kept = body.projectIndex[0];
      assert.ok(kept && typeof kept === "object" && "title" in kept);
      assert.equal(kept.title, "kept hit");
      assert.equal(body.projectIndexNote, undefined);
      assertNoServiceWrites(home);
    } finally {
      await mixed.close();
    }
  } finally {
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall fallback reads project and server identity from the explicit env snapshot", async () => {
  const current = project("explicit-env");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-scope-env-home-"));
  const server = await fakePluginServer([]);
  const previous = { url: process.env.ANS_SERVER_URL, token: process.env.ANS_SERVER_TOKEN };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_SERVER_URL: server.url,
    ANS_SERVER_TOKEN: "explicit-env-token",
  };
  // A live process env that disagrees must not win over the snapshot.
  process.env.ANS_SERVER_URL = "http://127.0.0.1:1";
  process.env.ANS_SERVER_TOKEN = "stale-token";
  try {
    const resolved = resolveRecallProjects([], env, current);
    assert.deepEqual(resolved.projects, [realpathSync(current)]);

    const recall = await recallProjectIndex("anything", 3, [], env, current);
    assert.equal(recall.note, undefined, "the snapshot's server answered");
    assert.equal(server.bodies.length, 1);
    assert.equal((server.bodies[0] as Record<string, unknown>).projectPath, realpathSync(current));
    assert.deepEqual(recall.projects, [realpathSync(current)]);
  } finally {
    if (previous.url === undefined) delete process.env.ANS_SERVER_URL; else process.env.ANS_SERVER_URL = previous.url;
    if (previous.token === undefined) delete process.env.ANS_SERVER_TOKEN; else process.env.ANS_SERVER_TOKEN = previous.token;
    await server.close();
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall_memory uses the engine host snapshot for project identity", async () => {
  const current = project("recall-host");
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-scope-recall-home-"));
  const server = await fakePluginServer([]);
  const previous = { url: process.env.ANS_SERVER_URL, token: process.env.ANS_SERVER_TOKEN };
  const host = makeHostEnv({
    env: {
      HOME: home,
      USERPROFILE: home,
      ANS_SERVER_URL: server.url,
      ANS_SERVER_TOKEN: "recall-host-token",
    },
    cwd: current,
  });
  process.env.ANS_SERVER_URL = "http://127.0.0.1:1";
  process.env.ANS_SERVER_TOKEN = "stale-token";
  try {
    const handlers: Record<string, (args: unknown) => Promise<any>> = {};
    const engine = {
      host,
      store: { searchMemory: async () => [] },
      observation: { recordOperation: async (_o: unknown, cb: (s: unknown) => unknown) => cb({}) },
    } as unknown as CompositionResult;
    registerRecallMemory({
      registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<any>) => {
        handlers[name] = handler;
      },
    } as any, engine);
    const result = await handlers.recall_memory!({ query: "anything", limit: 5 });
    assert.notEqual(result?.isError, true);
    assert.equal(server.bodies.length, 1, "the host snapshot reached the plugin server");
    assert.equal((server.bodies[0] as Record<string, unknown>).projectPath, realpathSync(current));
  } finally {
    if (previous.url === undefined) delete process.env.ANS_SERVER_URL; else process.env.ANS_SERVER_URL = previous.url;
    if (previous.token === undefined) delete process.env.ANS_SERVER_TOKEN; else process.env.ANS_SERVER_TOKEN = previous.token;
    await server.close();
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("recall fallback reports an unknown project instead of borrowing one", async () => {
  const plain = mkdtempSync(join(tmpdir(), "ans-mcp-scope-plain-"));
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-scope-home-"));
  const previous = {
    cwd: process.cwd(),
    url: process.env.ANS_SERVER_URL,
    token: process.env.ANS_SERVER_TOKEN,
    home: process.env.HOME,
    profile: process.env.USERPROFILE,
  };
  process.chdir(plain);
  // No env token and an empty install dir: sharedToken() must not read or
  // create anything in the operator's home.
  delete process.env.ANS_SERVER_TOKEN;
  process.env.ANS_SERVER_URL = "http://127.0.0.1:1";
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const recall = await recallProjectIndex("anything", 3, [], process.env, process.cwd());
    assert.equal(recall.hits.length, 0);
    assert.match(recall.note ?? "", /project index unavailable/);
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({
      ANS_SERVER_URL: previous.url,
      ANS_SERVER_TOKEN: previous.token,
      HOME: previous.home,
      USERPROFILE: previous.profile,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(plain, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("explicit project paths: the user allowlist gates the whole scope", () => {
  const allowed = project("scope-allowed");
  const evil = project("scope-allowed-evil");
  const other = project("scope-other");
  const current = project("scope-current");
  const home = allowlistHome([allowed]);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  const configPath = join(home, ".ans", "config.toml");
  const link = join(home, "allowed-alias");
  try {
    // A listed project is read; the audit says the allowlist decided.
    const ok = resolveRecallProjects([allowed], env, process.cwd());
    assert.deepEqual(ok.projects, [realpathSync(allowed)]);
    assert.deepEqual(ok.notes, []);
    assert.deepEqual(ok.audit, {
      decision: "allow", source: "allowlist", paths: [allowed], projects: [realpathSync(allowed)],
    });

    // One unlisted path rejects the whole scope: no partial results.
    const mixed = resolveRecallProjects([allowed, other], env, process.cwd());
    assert.deepEqual(mixed.projects, [], "a bad path must not produce partial results");
    assert.match(mixed.notes.join("; "), /project_not_allowlisted/);
    assert.ok(mixed.notes.join("; ").includes(configPath),
      "the refusal names the config file actually in use, not a layout guess");
    assert.deepEqual(mixed.audit, {
      decision: "deny", source: "allowlist", paths: [allowed, other], failedPath: other,
      reason: "project_not_allowlisted",
    });
    assert.equal(mixed.notes.length, 1, "one refusal line, not one per path");

    // "Not listed" and "not on this machine" read the same; a refusal is not a probe.
    const missing = join(home, "no-such-project");
    assert.deepEqual(
      resolveRecallProjects([other], env, process.cwd()).notes,
      resolveRecallProjects([missing], env, process.cwd()).notes,
    );

    // A relative path is outside the absolute list and gets the same code.
    const relative = resolveRecallProjects(["."], env, process.cwd());
    assert.deepEqual(relative.projects, []);
    assert.match(relative.notes.join("; "), /project_not_allowlisted/);
    assert.ok(!relative.notes.join("; ").includes("must be absolute"), "the refusal does not explain path syntax");

    // `..`, a sibling whose name starts with the allowed name, and a symlink:
    // equality after realpath, never a prefix match.
    const viaDotDot = join(allowed, "..", basename(evil));
    assert.deepEqual(resolveRecallProjects([viaDotDot], env, process.cwd()).projects, []);
    assert.deepEqual(resolveRecallProjects([evil], env, process.cwd()).projects, []);
    symlinkSync(allowed, link, process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(resolveRecallProjects([link], env, process.cwd()).projects, [realpathSync(allowed)]);
    if (process.platform === "win32") {
      // Windows compares case-insensitively after canonicalization; a different
      // drive-letter case is the same project, not an unlisted one.
      const drive = allowed.charAt(0);
      const cased = (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase())
        + allowed.slice(1);
      const casedProjects = resolveRecallProjects([cased], env, process.cwd()).projects;
      assert.equal(casedProjects.length, 1);
      assert.ok(
        samePath(casedProjects[0]!, realpathSync(allowed)),
        "a drive-letter case difference names the same project (realpath keeps the input casing)",
      );
    }

    // Duplicate spellings resolve to one scope before any cap.
    assert.deepEqual(
      resolveRecallProjects([allowed, allowed, " " + allowed + " "], env, process.cwd()).projects,
      [realpathSync(allowed)],
    );

    // The current workspace needs no entry; it is not a cross-project read.
    // A path inside it resolves to the same root, so it is the same read.
    mkdirSync(join(current, "child"));
    const asCurrent = resolveRecallProjects([current], env, current);
    assert.deepEqual(asCurrent.projects, [realpathSync(current)]);
    assert.equal(asCurrent.audit?.source, "current_workspace");
    assert.deepEqual(
      resolveRecallProjects([join(current, "child")], env, current).projects,
      [realpathSync(current)],
      "a child of the current workspace is the current workspace",
    );

    // A project's own `.ans/config.toml` cannot grant itself.
    writeFileSync(
      join(current, ".ans", "config.toml"),
      `[recall]\nprojects = [${JSON.stringify(current)}]\n`,
      "utf8",
    );
    const selfGrant = resolveRecallProjects([current], env, process.cwd());
    assert.deepEqual(selfGrant.projects, [], "only the user-level file is read");

    // A bad entry is skipped and named; the good entry still applies.
    writeFileSync(configPath, `[recall]\nprojects = [${JSON.stringify(allowed)}, "relative/dir"]\n`, "utf8");
    const withBadEntry = resolveRecallProjects([allowed], env, process.cwd());
    assert.deepEqual(withBadEntry.projects, [realpathSync(allowed)]);
    assert.match(withBadEntry.notes.join("; "), /^\[config\]/);
    assert.match(withBadEntry.notes.join("; "), /"relative\/dir".*not an absolute path/);
    assert.deepEqual(withBadEntry.audit, {
      decision: "allow", source: "allowlist", paths: [allowed], projects: [realpathSync(allowed)],
    });

    // Broken user config fails closed with its own note and the stable code.
    writeFileSync(configPath, `[recall\nprojects = [${JSON.stringify(allowed)}]\n`, "utf8");
    const broken = resolveRecallProjects([allowed], env, process.cwd());
    assert.deepEqual(broken.projects, []);
    assert.match(broken.notes.join("; "), /TOML parse failed/);
    assert.match(broken.notes.join("; "), /project_not_allowlisted/);

    // No process cache: the next call sees the rewritten list.
    writeFileSync(configPath, `[recall]\nprojects = [${JSON.stringify(other)}]\n`, "utf8");
    assert.deepEqual(resolveRecallProjects([other], env, process.cwd()).projects, [realpathSync(other)]);

    const many = Array.from({ length: 11 }, (_value, index) => project("scope-many-" + index));
    try {
      // A config fault stays visible even when the path count alone rejects.
      writeFileSync(configPath, `[recall]\nprojects = ["relative/dir"]\n`, "utf8");
      const tooMany = resolveRecallProjects(many, env, process.cwd());
      assert.deepEqual(tooMany.projects, []);
      assert.match(tooMany.notes.join("; "), /max 10/);
      assert.match(tooMany.notes.join("; "), /"relative\/dir".*not an absolute path/);
      assert.equal(tooMany.audit?.reason, "too_many_projects");
    } finally {
      for (const dir of many) rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    for (const dir of [allowed, evil, other, current, home]) rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit cross-project recall leaves one audit event, and a refusal sends no project request", async () => {
  const current = project("audit-current");
  const other = project("audit-other");
  const unlisted = project("audit-unlisted");
  const home = allowlistHome([other]);
  const server = await fakePluginServer([]);
  const previousCwd = process.cwd();
  process.chdir(current);

  const events: Array<{ name: string; attributes: Record<string, unknown> }> = [];
  type ToolResult = { isError?: boolean; content: Array<{ text: string }> };
  const handlers: Record<string, (args: unknown) => Promise<ToolResult>> = {};
  const engine = {
    host: makeHostEnv({
      env: { HOME: home, USERPROFILE: home, ANS_SERVER_URL: server.url, ANS_SERVER_TOKEN: "audit-token" },
      cwd: current,
    }),
    store: { searchMemory: async () => [] },
    observation: {
      recordOperation: async (_options: unknown, callback: (span: unknown) => unknown) =>
        callback({
          addEvent: (name: string, attributes: Record<string, unknown>) => events.push({ name, attributes }),
        }),
    },
  } as unknown as CompositionResult;
  registerRecallMemory({
    registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<ToolResult>) => {
      handlers[name] = handler;
    },
  } as unknown as Parameters<typeof registerRecallMemory>[0], engine);

  try {
    const allowed = await handlers.recall_memory!({ query: "q", limit: 5, projectPaths: [other] });
    assert.notEqual(allowed?.isError, true);
    assert.equal(server.bodies.length, 1, "the allowlisted project is read");
    assert.deepEqual(events, [{
      name: "project_index.recall",
      attributes: {
        "project.index.decision": "allow",
        "project.index.source": "allowlist",
        "project.index.paths": JSON.stringify([other]),
        "project.index.projects": JSON.stringify([realpathSync(other)]),
      },
    }]);

    events.length = 0;
    const denied = await handlers.recall_memory!({ query: "q", limit: 5, projectPaths: [other, unlisted] });
    assert.notEqual(denied?.isError, true, "internal recall still answers; only the project scope is refused");
    const body = JSON.parse(denied.content[0].text) as { projectIndex: unknown[]; projectIndexNote?: string };
    assert.deepEqual(body.projectIndex, [], "no partial project results");
    assert.match(body.projectIndexNote ?? "", /project_not_allowlisted/);
    assert.equal(server.bodies.length, 1, "a refused scope never reaches the plugin server");
    assert.deepEqual(events, [{
      name: "project_index.recall",
      attributes: {
        "project.index.decision": "deny",
        "project.index.source": "allowlist",
        "project.index.paths": JSON.stringify([other, unlisted]),
        "project.index.failedPath": unlisted,
        "project.index.reason": "project_not_allowlisted",
      },
    }]);

    // Internal hits already fill the limit: the explicit scope is still
    // checked, refused, and audited; no project request is made.
    events.length = 0;
    Object.assign(engine.store, {
      searchMemory: async () => [{
        role: "user", content: "internal hit", rank: 1, sessionId: "s", rowid: 1,
        url: null, fetchedAt: null, hasContent: false, sections: [],
      }],
    });
    const filled = await handlers.recall_memory!({ query: "q", limit: 1, projectPaths: [unlisted] });
    const filledBody = JSON.parse(filled.content[0].text) as { projectIndexNote?: string };
    assert.match(filledBody.projectIndexNote ?? "", /project_not_allowlisted/);
    assert.equal(server.bodies.length, 1, "the filled recall never reads the project index");
    assert.deepEqual(events, [{
      name: "project_index.recall",
      attributes: {
        "project.index.decision": "deny",
        "project.index.source": "allowlist",
        "project.index.paths": JSON.stringify([unlisted]),
        "project.index.failedPath": unlisted,
        "project.index.reason": "project_not_allowlisted",
      },
    }]);

    // A whitespace-only list is no explicit scope: no gate, no audit, no note.
    events.length = 0;
    const blank = await handlers.recall_memory!({ query: "q", limit: 1, projectPaths: [" "] });
    const blankBody = JSON.parse(blank.content[0].text) as { projectIndexNote?: string };
    assert.equal(blankBody.projectIndexNote, undefined);
    assert.deepEqual(events, []);
  } finally {
    process.chdir(previousCwd);
    await server.close();
    for (const dir of [current, other, unlisted, home]) rmSync(dir, { recursive: true, force: true });
  }
});

test("shared research archive stays shared when the project index is unavailable", async () => {
  // N2: project-local isolation must not narrow the research archive. The
  // archive hit below is not project-filtered; only the project-index fallback
  // is, and it reports itself unavailable here.
  const plain = mkdtempSync(join(tmpdir(), "ans-mcp-scope-shared-"));
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-scope-shared-home-"));
  const previous = {
    cwd: process.cwd(),
    url: process.env.ANS_SERVER_URL,
    token: process.env.ANS_SERVER_TOKEN,
    home: process.env.HOME,
    profile: process.env.USERPROFILE,
  };
  process.chdir(plain);
  delete process.env.ANS_SERVER_TOKEN;
  process.env.ANS_SERVER_URL = "http://127.0.0.1:1";
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const handlers: Record<string, (args: unknown) => Promise<any>> = {};
    const engine = {
      host: captureHostEnv(),
      store: {
        searchMemory: async () => [
          { role: "user", content: "SHARED-RESEARCH-ROW", rank: 1, sessionId: "s1", rowid: 1 },
        ],
      },
      observation: {
        recordOperation: async (_options: unknown, callback: (span: unknown) => unknown) => callback({}),
      },
    };
    registerRecallMemory(
      {
        registerTool: (name: string, _config: unknown, handler: (args: unknown) => Promise<any>) => {
          handlers[name] = handler;
        },
      } as any,
      engine as any,
    );
    const result = await handlers.recall_memory!({ query: "Knicks", limit: 5 });
    assert.notEqual(result?.isError, true);
    const body = JSON.parse(result.content[0].text) as {
      internal: Array<{ content: string }>;
      hitsCount: number;
      projectIndexNote?: string;
    };
    assert.equal(body.internal.length, 1, "the shared archive is read regardless of the project");
    assert.equal(body.internal[0]!.content, "SHARED-RESEARCH-ROW");
    assert.equal(body.hitsCount, 1);
    assert.match(body.projectIndexNote ?? "", /unavailable/);
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({
      ANS_SERVER_URL: previous.url,
      ANS_SERVER_TOKEN: previous.token,
      HOME: previous.home,
      USERPROFILE: previous.profile,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(plain, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
