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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recallProjectIndex, resolveRecallProjects } from "../src/project-index.js";
import { makeHostEnv, type CompositionResult } from "@anysearch-cli/kernel";
import { registerRecallMemory } from "../src/tools/recall-memory.tool.js";

function project(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ans-mcp-scope-" + tag + "-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  return dir;
}

async function fakePluginServer(
  hits: unknown[],
): Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { bodies.push({}); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hits }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: "http://127.0.0.1:" + port,
    bodies,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test("recall fallback sends the current project and parses the hits", async () => {
  const current = project("current");
  const other = project("other");
  const previous = { cwd: process.cwd(), url: process.env.ANS_SERVER_URL, token: process.env.ANS_SERVER_TOKEN };
  const server = await fakePluginServer([
    { title: "Knicks win 2026 NBA Finals", url: "https://www.nba.com/news/x", snippet: "New York beat San Antonio", source: "tavily", rank: 1, createdAt: "now", projectPath: realpathSync(current) },
  ]);
  process.chdir(current);
  process.env.ANS_SERVER_URL = server.url;
  process.env.ANS_SERVER_TOKEN = "mcp-scope-token";
  try {
    const single = await recallProjectIndex("Knicks Finals", 3, [], process.env, process.cwd());
    assert.equal(single.hits.length, 1);
    assert.equal(single.hits[0]!.title, "Knicks win 2026 NBA Finals");
    assert.equal(server.bodies[0]!.projectPath, realpathSync(current), "one project is the default scope");
    assert.deepEqual(single.projects, [realpathSync(current)]);

    const cross = await recallProjectIndex("Knicks Finals", 3, [other], process.env, process.cwd());
    assert.deepEqual(
      server.bodies[1]!.projects,
      [realpathSync(other)],
      "an explicit projectPaths list replaces the current project instead of adding to it",
    );
    assert.equal(cross.projects.length, 1);
  } finally {
    process.chdir(previous.cwd);
    if (previous.url === undefined) delete process.env.ANS_SERVER_URL; else process.env.ANS_SERVER_URL = previous.url;
    if (previous.token === undefined) delete process.env.ANS_SERVER_TOKEN; else process.env.ANS_SERVER_TOKEN = previous.token;
    await server.close();
    rmSync(current, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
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

test("explicit project paths: one bad path makes the whole scope unavailable", () => {
  const good = project("scope-good");
  const plain = mkdtempSync(join(tmpdir(), "ans-mcp-scope-plain-"));
  try {
    const mixed = resolveRecallProjects([good, plain], process.env, process.cwd());
    assert.deepEqual(mixed.projects, [], "a bad path must not produce partial results");
    assert.match(mixed.notes.join("; "), /project index unavailable/);

    const relative = resolveRecallProjects(["."], process.env, process.cwd());
    assert.deepEqual(relative.projects, [], "relative paths are refused like the server does");
    assert.match(relative.notes.join("; "), /must be absolute/);

    assert.deepEqual(
      resolveRecallProjects([good, good, " " + good + " "], process.env, process.cwd()).projects,
      [realpathSync(good)],
      "exact duplicates are one scope before the cap counts",
    );

    const many = Array.from({ length: 11 }, (_value, index) => project("scope-many-" + index));
    try {
      const tooMany = resolveRecallProjects(many, process.env, process.cwd());
      assert.deepEqual(tooMany.projects, []);
      assert.match(tooMany.notes.join("; "), /max 10/);
    } finally {
      for (const dir of many) rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(good, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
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
