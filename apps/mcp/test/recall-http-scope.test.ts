// #305: the HTTP MCP transport has no per-request workspace.
//
// A long-running HTTP server serves many callers, so its own working directory
// must not stand in for their projects (S3). This file is separate from
// recall-project-scope.test.ts because the transport marker is process-wide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpApp } from "../src/http.js";
import { recallProjectIndex, resolveRecallProjects } from "../src/project-index.js";
import { resolveRequestWorkspace } from "../src/request-workspace.js";
import { markHttpTransport } from "../src/transport-mode.js";
import { makeHostEnv, type CompositionResult } from "@anysearch-cli/kernel";
import { allowlistHome } from "./helpers/recall-fixtures.js";

function project(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ans-mcp-http-" + tag + "-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  return dir;
}

test("HTTP transport: implicit scope is unavailable, explicit projectPaths still works", () => {
  const previousCwd = process.cwd();
  const current = project("scope");
  const home = allowlistHome([current]);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  process.chdir(current);
  markHttpTransport();
  try {
    const implicit = resolveRecallProjects([], env, process.cwd());
    assert.deepEqual(implicit.projects, []);
    assert.match(implicit.notes.join("; "), /HTTP MCP server has no per-request workspace/);
    assert.ok(implicit.notes.join("; ").includes(join(home, ".ans", "config.toml")),
      "the HTTP refusal names the config file actually in use");

    // Only the legacy layout exists: the note must follow the reader there.
    const legacyHome = mkdtempSync(join(tmpdir(), "ans-mcp-http-legacy-"));
    mkdirSync(join(legacyHome, ".anysearch-cli"), { recursive: true });
    writeFileSync(join(legacyHome, ".anysearch-cli", "config.toml"), "", "utf8");
    try {
      const legacy = resolveRecallProjects([], { ...env, HOME: legacyHome, USERPROFILE: legacyHome }, process.cwd());
      assert.ok(legacy.notes.join("; ").includes(join(legacyHome, ".anysearch-cli", "config.toml")),
        "the refusal follows the reader to the legacy layout");
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }

    const explicit = resolveRecallProjects([current], env, process.cwd());
    assert.deepEqual(explicit.projects, [realpathSync(current)], "a listed projectPaths still works on HTTP");
    const emptyHome = join(home, "no-config");
    const unlisted = resolveRecallProjects([current], { ...env, HOME: emptyHome, USERPROFILE: emptyHome }, process.cwd());
    assert.deepEqual(unlisted.projects, [], "HTTP has no cwd fallback: an unlisted path is refused");
    assert.match(unlisted.notes.join("; "), /project_not_allowlisted/);
  } finally {
    process.chdir(previousCwd);
    rmSync(current, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

// #728: the host names its workspace in the x-ans-project header. A usable
// header becomes the request's current project; a missing, relative, or
// non-root header means "no workspace", never the server's own cwd.
test("HTTP transport: a valid x-ans-project header becomes the current workspace", () => {
  markHttpTransport();
  const dir = project("header-ok");
  try {
    const workspace = resolveRequestWorkspace(dir, process.env);
    assert.equal(workspace, realpathSync(dir), "the header resolves to the project root");
    assert.equal(
      resolveRequestWorkspace([dir], process.env),
      realpathSync(dir),
      "an array header uses its first value",
    );
    assert.equal(
      resolveRequestWorkspace([dir, dir], process.env),
      undefined,
      "two or more header values are ambiguous and count as no workspace",
    );
    const resolved = resolveRecallProjects([], process.env, process.cwd(), workspace);
    assert.deepEqual(resolved.projects, [realpathSync(dir)]);
    assert.deepEqual(resolved.notes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP transport: missing, relative, or non-root header means no workspace", () => {
  markHttpTransport();
  const plain = mkdtempSync(join(tmpdir(), "ans-mcp-http-plain-"));
  try {
    assert.equal(resolveRequestWorkspace(undefined, process.env), undefined, "missing header");
    assert.equal(resolveRequestWorkspace("", process.env), undefined, "empty header");
    assert.equal(resolveRequestWorkspace("   ", process.env), undefined, "blank header");
    assert.equal(resolveRequestWorkspace(".", process.env), undefined, "relative header is refused");
    assert.equal(
      resolveRequestWorkspace("%zz", process.env),
      undefined,
      "invalid percent-encoding counts as no workspace, never used raw",
    );
    assert.equal(
      resolveRequestWorkspace(plain, process.env),
      undefined,
      "a directory with no .git or .ans/config.toml is not a project root",
    );

    // Every unusable header maps to the same "no per-request workspace" answer
    // the missing-header case gives — it never borrows the server's cwd.
    const noHeader = resolveRecallProjects([], process.env, process.cwd());
    assert.deepEqual(noHeader.projects, []);
    assert.match(noHeader.notes.join("; "), /HTTP MCP server has no per-request workspace/);

    const invalidHeader = resolveRecallProjects(
      [],
      process.env,
      process.cwd(),
      resolveRequestWorkspace(plain, process.env),
    );
    assert.deepEqual(invalidHeader.projects, []);
    assert.match(invalidHeader.notes.join("; "), /HTTP MCP server has no per-request workspace/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

// #728: a directory name can legally contain `%`. Because the sender encodes,
// `%` must survive the encode → decode round-trip (a raw `%41` would otherwise
// decode to `A` and point at the wrong path).
test("HTTP transport: a percent sign in the project name survives the header", () => {
  markHttpTransport();
  const dir = mkdtempSync(join(tmpdir(), "ans-%41-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  try {
    assert.equal(resolveRequestWorkspace(encodeURIComponent(dir), process.env), realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// End to end: the header workspace is what the plugin server is asked to read.
// The request goes out as a single `projectPath` (the current project), not as
// the explicit cross-project `projects` list.
test("HTTP transport: recall reads the project the header names", async () => {
  const dir = project("header-recall");
  const bodies: Array<Record<string, unknown>> = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { bodies.push({}); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hits: [{ title: "hit", url: "u", snippet: "s", source: "tavily", rank: 1 }] }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = address && typeof address === "object" ? address.port : 0;
  markHttpTransport();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ANS_SERVER_URL: "http://127.0.0.1:" + port,
    ANS_SERVER_TOKEN: "http-scope-token",
  };
  try {
    const workspace = resolveRequestWorkspace(dir, env);
    const recall = await recallProjectIndex("q", 3, [], env, process.cwd(), workspace);
    assert.equal(recall.hits.length, 1);
    assert.deepEqual(recall.projects, [realpathSync(dir)]);
    assert.equal(bodies[0]!.projectPath, realpathSync(dir), "the header project is read as the current project");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// #728: header values are ByteString-only, so the dsh adapter percent-encodes
// the workspace. A non-ASCII project root must decode back before validation.
test("HTTP transport: a percent-encoded non-ASCII header decodes to its project", () => {
  markHttpTransport();
  const dir = mkdtempSync(join(tmpdir(), "工作区-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  try {
    assert.equal(resolveRequestWorkspace(encodeURIComponent(dir), process.env), realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Integration: the whole wire, not just the pure helpers. A real HTTP POST goes
// through createHttpApp → reads x-ans-project → stores it in the request context
// → recall_memory reads it from there.
function httpRecallEngine(host: ReturnType<typeof makeHostEnv>): CompositionResult {
  const span: any = {
    addEvent() {},
    setAttributes() {},
    startSpan: async (_options: unknown, callback: (value: unknown) => unknown) => callback(span),
    finish() {},
  };
  const store = {
    searchMemory: async () => [],
    resolveQueryObject: () => undefined,
  };
  const observation = { recordOperation: async (_options: unknown, callback: (value: unknown) => unknown) => callback(span) };
  return { host, store, observation } as unknown as CompositionResult;
}

async function startRecallApp(engine: CompositionResult) {
  const app = createHttpApp(engine);
  const httpServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  const close = () => new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
    httpServer.closeAllConnections?.();
  });
  return { post, close };
}

async function fakeRecallServer(): Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { bodies.push({}); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hits: [] }));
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

test("HTTP transport: createHttpApp carries the header workspace into recall_memory", async () => {
  markHttpTransport();
  const workspace = project("http-workspace");
  const otherCwd = mkdtempSync(join(tmpdir(), "ans-mcp-http-other-"));
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-http-home-"));
  const server = await fakeRecallServer();
  const host = makeHostEnv({
    env: { HOME: home, USERPROFILE: home, ANS_SERVER_URL: server.url, ANS_SERVER_TOKEN: "http-workspace-token" },
    cwd: otherCwd,
  });
  const { post, close } = await startRecallApp(httpRecallEngine(host));
  try {
    const call = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "recall_memory", arguments: { query: "q", limit: 5 } },
    };
    const withHeader = await post(call, { "x-ans-project": encodeURIComponent(workspace) });
    assert.equal(withHeader.status, 200);
    assert.notEqual(withHeader.json?.result?.isError, true);
    assert.equal(server.bodies.length, 1, "the header workspace reached the plugin server");
    assert.equal(server.bodies[0]!.projectPath, realpathSync(workspace), "recall reads the header project");

    const noHeader = await post({ ...call, id: 2 });
    assert.equal(noHeader.status, 200);
    const text = String(noHeader.json?.result?.content?.[0]?.text ?? "");
    const body = JSON.parse(text) as { projectIndexNote?: string };
    assert.match(body.projectIndexNote ?? "", /no per-request workspace/, "no header is reported, not borrowed from cwd");
    assert.equal(server.bodies.length, 1, "without a header the server cwd is NOT used");
  } finally {
    await close();
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(otherCwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
