// #305: the HTTP MCP transport has no per-request workspace.
//
// A long-running HTTP server serves many callers, so its own working directory
// must not stand in for their projects (S3). This file is separate from
// recall-project-scope.test.ts because the transport marker is process-wide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recallProjectIndex, resolveRecallProjects } from "../src/project-index.js";
import { resolveRequestWorkspace } from "../src/request-workspace.js";
import { markHttpTransport } from "../src/transport-mode.js";

function project(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ans-mcp-http-" + tag + "-"));
  mkdirSync(join(dir, ".ans"), { recursive: true });
  writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
  return dir;
}

test("HTTP transport: implicit scope is unavailable, explicit projectPaths still works", () => {
  const previousCwd = process.cwd();
  const current = project("scope");
  process.chdir(current);
  markHttpTransport();
  try {
    const implicit = resolveRecallProjects([], process.env, process.cwd());
    assert.deepEqual(implicit.projects, []);
    assert.match(implicit.notes.join("; "), /HTTP MCP server has no per-request workspace/);
    const explicit = resolveRecallProjects([current], process.env, process.cwd());
    assert.deepEqual(explicit.projects, [realpathSync(current)], "projectPaths still works on HTTP");
  } finally {
    process.chdir(previousCwd);
    rmSync(current, { recursive: true, force: true });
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
