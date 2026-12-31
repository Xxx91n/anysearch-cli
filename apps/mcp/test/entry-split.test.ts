// #1129 — MCP entry split and --help/--version fast paths.
//
// Source-level import graphs prove what each mode can load. Subprocess tests
// cover the fast paths (no DB/process row), argument validation, and the
// required-loader failure path (clear error, drain, exit 1; the bridge skips
// the store drain and never loads exit-drain).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { entryErrorText, writeEntryStderr, type EntryStderrSink } from "../src/entry-error.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_DIR = join(HERE, "..");
const SRC = join(MCP_DIR, "src");
const ENTRY = join(SRC, "index.ts");
const FIXTURES = join(HERE, "fixtures");
const REPO_ROOT = join(HERE, "..", "..", "..");

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

function repoPath(file: string): string {
  return relative(REPO_ROOT, file).split(sep).join("/");
}

function specifiers(file: string, followDynamic: boolean): string[] {
  const text = withoutComments(readFileSync(file, "utf8"));
  const specs = new Set<string>();
  for (const match of text.matchAll(/\bfrom\s+["']([^"']+)["']/g)) specs.add(match[1]!);
  for (const match of text.matchAll(/\bimport\s+["']([^"']+)["']/g)) specs.add(match[1]!);
  if (followDynamic) {
    for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.add(match[1]!);
  }
  return [...specs];
}

function localTarget(file: string, specifier: string): string {
  const raw = resolve(dirname(file), specifier);
  if (existsSync(raw)) return raw;
  if (raw.endsWith(".js")) {
    const ts = raw.slice(0, -3) + ".ts";
    if (existsSync(ts)) return ts;
  }
  throw new Error("cannot resolve local import " + specifier + " from " + file);
}

function localGraph(root: string, followDynamic: boolean): { files: string[]; external: string[] } {
  const files = new Set<string>();
  const external = new Set<string>();
  const queue = [root];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of specifiers(file, followDynamic)) {
      if (specifier.startsWith(".")) queue.push(localTarget(file, specifier));
      else external.add(specifier);
    }
  }
  return {
    files: [...files].map(repoPath).sort(),
    external: [...external].sort(),
  };
}

function fakeStderr(write: EntryStderrSink["write"]) {
  let errorListener: (() => void) | undefined;
  const sink: EntryStderrSink = {
    once(event, listener) {
      if (event === "error") errorListener = listener;
    },
    off(event, listener) {
      if (event === "error" && errorListener === listener) errorListener = undefined;
    },
    write,
  };
  return { sink, emitError: () => errorListener?.(), hasErrorListener: () => errorListener !== undefined };
}

test("writeEntryStderr resolves on write completion, error event, sync throw, and timeout", async () => {
  let completed: (() => void) | undefined;
  const normal = fakeStderr((_chunk, callback) => { completed = callback; });
  const normalPromise = writeEntryStderr("x", normal.sink);
  completed?.();
  await normalPromise;
  assert.equal(normal.hasErrorListener(), false);

  const errored = fakeStderr(() => {});
  const errorPromise = writeEntryStderr("x", errored.sink);
  errored.emitError();
  await errorPromise;
  assert.equal(errored.hasErrorListener(), false);

  const thrown = fakeStderr(() => { throw new Error("closed"); });
  await writeEntryStderr("x", thrown.sink);
  assert.equal(thrown.hasErrorListener(), false);

  const stuck = fakeStderr(() => {});
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await writeEntryStderr("x", stuck.sink, 20);
    assert.equal(stuck.hasErrorListener(), false);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("entryErrorText falls back when the error cannot be stringified", () => {
  assert.equal(entryErrorText(new Error("boom")), "boom");
  const hostile = {
    toString() {
      throw new Error("no string");
    },
  };
  assert.equal(entryErrorText(hostile), "[unprintable error]");
});

test("the entry's static graph stays tiny for the --help/--version fast paths", () => {
  const { files, external } = localGraph(ENTRY, false);
  assert.deepEqual(files, [
    "apps/mcp/src/cli-args.ts",
    "apps/mcp/src/entry-error.ts",
    "apps/mcp/src/index.ts",
    "apps/mcp/src/loader.ts",
    "apps/mcp/src/version.ts",
  ]);
  assert.deepEqual(external, ["@anysearch-cli/retriever/num"]);
});

test("every entry dynamic import is a static string literal covering each mode", () => {
  const text = withoutComments(readFileSync(ENTRY, "utf8"));
  const calls = [...text.matchAll(/\bimport\s*\(/g)].length;
  const literals = [...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]);
  assert.equal(literals.length, calls, "no dynamic import takes a variable specifier");
  assert.deepEqual(new Set(literals), new Set([
    "./status.js",
    "./bridge/index.js",
    "./entry-http.js",
    "./entry-server.js",
    "./exit-drain.js",
  ]));
});

test("stdio mode loads no HTTP module", () => {
  const { files, external } = localGraph(join(SRC, "entry-server.ts"), true);
  assert.ok(files.includes("apps/mcp/src/server.ts"));
  assert.ok(files.includes("apps/mcp/src/mcp-process.ts"));
  assert.ok(files.includes("apps/mcp/src/exit-drain.ts"));
  for (const forbidden of [
    "apps/mcp/src/http.ts",
    "apps/mcp/src/daemon.ts",
    "apps/mcp/src/entry-http.ts",
    "apps/mcp/src/http-idle.ts",
    "apps/mcp/src/http-standalone.ts",
    "apps/mcp/src/http-server.ts",
  ]) {
    assert.ok(!files.includes(forbidden), forbidden + " must not load in stdio mode");
  }
  assert.ok(!external.includes("express"), "stdio must not load express");
  assert.ok(!external.includes("@modelcontextprotocol/node"), "stdio must not load the HTTP SDK");
  assert.ok(external.includes("@modelcontextprotocol/server/stdio"));
});

test("HTTP mode loads the HTTP modules", () => {
  const { files, external } = localGraph(join(SRC, "entry-http.ts"), true);
  assert.ok(files.includes("apps/mcp/src/http.ts"));
  assert.ok(files.includes("apps/mcp/src/daemon.ts"));
  assert.ok(files.includes("apps/mcp/src/http-standalone.ts"));
  assert.ok(files.includes("apps/mcp/src/http-idle.ts"));
  assert.ok(external.includes("express"));
  assert.ok(external.includes("@modelcontextprotocol/node"));
});

test("both MCP build configs use the shared explicit external list", () => {
  const deps = ["express", "@modelcontextprotocol/node", "@modelcontextprotocol/server", "zod"];
  const shared = readFileSync(join(REPO_ROOT, "scripts/mcp-runtime-deps.mjs"), "utf8");
  for (const dep of deps) {
    assert.ok(shared.includes('"' + dep + '"'), "shared MCP deps list names " + dep);
  }
  for (const [file, anchor] of [
    ["apps/cli/tsup.config.ts", 'outDir: "mcp/dist"'],
    ["apps/mcp/tsup.config.ts", "export default defineConfig"],
  ] as const) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    const start = text.indexOf(anchor);
    assert.ok(start >= 0, file + " has the MCP build block");
    const match = text.slice(start).match(/external:\s*\[([\s\S]*?)\]/);
    assert.ok(match, file + " MCP build has an explicit external array");
    assert.ok(match[1]!.includes("...MCP_EXTERNAL_DEPS"), file + " external array uses MCP_EXTERNAL_DEPS");
  }
});

function runEntry(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ["--import", "tsx", ENTRY, ...args], {
    cwd: MCP_DIR,
    env,
    encoding: "utf8",
    timeout: 60000,
  });
}

function runEntryWithHook(args: string[], env: NodeJS.ProcessEnv) {
  const hook = pathToFileURL(join(FIXTURES, "register-fail-import.mjs")).href;
  const probe = pathToFileURL(join(FIXTURES, "drain-probe.ts")).href;
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", hook, "--import", probe, ENTRY, ...args],
    { cwd: MCP_DIR, env, encoding: "utf8", timeout: 60000 },
  );
}

test("--help and --version are fast paths without DB or process rows", { timeout: 60000 }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-1129-fast-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dbPath = join(home, "ans.db");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ANS_DB_PATH: dbPath };

  for (const flag of ["--help", "-h", "--bridge", "--daemon"]) {
    const args = flag.startsWith("--") && flag !== "--help" ? [flag, "--help"] : [flag];
    const result = runEntry(args, env);
    assert.equal(result.status, 0, flag + ": " + (result.stderr || String(result.error)));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage: ans-mcp/);
    assert.equal(existsSync(dbPath), false, flag + " must not touch the DB");
  }

  for (const args of [["status", "--help"], ["status", "-h"]]) {
    const result = runEntry(args, env);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage: ans-mcp/);
    assert.equal(existsSync(dbPath), false, "status help must not touch the DB");
  }

  for (const flag of ["--version", "-v"]) {
    const result = runEntry([flag], env);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(result.stdout, "0.0.0\n", "dev source fallback version");
    assert.equal(result.stderr, "");
    assert.equal(existsSync(dbPath), false, flag + " must not touch the DB");
  }

  const versionWins = runEntry(["--help", "--version"], env);
  assert.equal(versionWins.status, 0, versionWins.stderr);
  assert.equal(versionWins.stdout, "0.0.0\n");
  assert.equal(versionWins.stderr, "");

  const invalid = runEntry(["--version", "--bogus"], env);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /unknown argument: --bogus/);
  assert.match(invalid.stderr, /Usage: ans-mcp/);
  assert.equal(existsSync(dbPath), false);
});

test("a required stdio loader failure reports clearly, drains, and exits 1", { timeout: 60000 }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-1129-fail-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "drained.txt");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_DB_PATH: join(home, "ans.db"),
    FAIL_IMPORT: "entry-server",
    DRAIN_REPORT: marker,
  };

  const result = runEntryWithHook(["--transport", "stdio"], env);
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.match(result.stderr, /anysearch MCP server error: failed to load entry-server\.js:/);
  assert.match(result.stderr, /simulated load failure/);
  assert.equal(existsSync(marker), true, "the store drain ran before exit");
});

test("an HTTP loader failure reports clearly, drains, and exits 1", { timeout: 60000 }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-1129-http-fail-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "drained.txt");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_DB_PATH: join(home, "ans.db"),
    FAIL_IMPORT: "entry-http",
    DRAIN_REPORT: marker,
  };

  const result = runEntryWithHook(["--transport", "http"], env);
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.match(result.stderr, /anysearch MCP server error: failed to load entry-http\.js:/);
  assert.equal(existsSync(marker), true, "the store drain ran before exit");
});

test("a status loader failure reports clearly and skips the store drain", { timeout: 60000 }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-1129-status-fail-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "drained.txt");
  const dbPath = join(home, "ans.db");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_DB_PATH: dbPath,
    FAIL_IMPORT: "status",
    DRAIN_REPORT: marker,
  };

  const result = runEntryWithHook(["status"], env);
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.match(result.stderr, /anysearch MCP server error: failed to load status\.js:/);
  assert.equal(existsSync(marker), false, "status failure must not load exit-drain/store");
  assert.equal(existsSync(dbPath), false, "status failure must not touch the DB");
});

test("a bridge loader failure reports clearly and skips the store drain", { timeout: 60000 }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-1129-bridge-fail-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "drained.txt");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ANS_DB_PATH: join(home, "ans.db"),
    FAIL_IMPORT: "bridge/index",
    DRAIN_REPORT: marker,
  };

  const result = runEntryWithHook(["--bridge"], env);
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.match(result.stderr, /anysearch MCP server error: failed to load bridge\/index\.js:/);
  assert.equal(existsSync(marker), false, "bridge failure must not load exit-drain/store");
});
