// The guard's self-test: the shapes it must catch, and the trees it refuses to
// judge. The named-file path needs no Git; discovery gets a throwaway repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gitEnv } from "../preflight-git.mjs";
import { ALLOWED, allowlistOutOfScope } from "../check-pi-boundary.mjs";

const CLI = fileURLToPath(new URL("../check-pi-boundary.mjs", import.meta.url));
// The reviewed seams and their level, pinned here on purpose: deleting an entry
// or loosening it to type-only must be a deliberate edit in two places.
const SCAFFOLD = new Map([
  ["packages/kernel/src/pi-runtime.ts", "value"],
  ["packages/kernel/src/pi-sdk.ts", "value"],
  ["packages/kernel/src/pi-session-record.ts", "type"],
  ["packages/kernel/src/llm-init.ts", "value"],
  ["packages/kernel/src/pi-session-recovery.ts", "value"],
  ["packages/kernel/src/chat-attempt.ts", "value"],
  ["packages/kernel/src/message-text.ts", "value"],
  ["packages/kernel/src/fetch-tool.ts", "value"],
  ["packages/store/src/observation.ts", "value"],
]);

const VALUE_IMPORT = 'import { SessionManager } from "@earendil-works/pi-coding-agent";\n';
const TYPE_IMPORT = 'import type { SessionEntry } from "@earendil-works/pi-coding-agent";\n';

/** The clean skeleton plus any overrides, before any are skipped. */
function fixture(files) {
  return {
    ...Object.fromEntries([...SCAFFOLD].map(([file, level]) => [file, level === "type" ? TYPE_IMPORT : VALUE_IMPORT])),
    ...files,
  };
}

/** How many files in the fixture the guard's discovery should find. */
function expectedSources(files, skip) {
  return Object.keys(fixture(files)).filter((name) =>
    !skip.includes(name) &&
    /^(?:apps|packages)\/[^/]+\/src\//.test(name) &&
    [".ts", ".mts", ".cts", ".tsx"].includes(path.posix.extname(name))
  ).length;
}

/** A throwaway tree with the clean skeleton; `files` overrides or adds paths. */
function tree(files, { git = false, skip = [] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-pi-boundary-"));
  const all = fixture(files);
  for (const [name, body] of Object.entries(all)) {
    if (skip.includes(name)) continue;
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), body, "utf8");
  }
  if (git) {
    const init = spawnSync("git", ["init", "--quiet"], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(init.status, 0, init.stderr);
    const add = spawnSync("git", ["add", "--", "."], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(add.status, 0, add.stderr);
  }
  return dir;
}

/** Run the guard against one throwaway checkout. */
function check(files, { args, git = false, skip = [] } = {}) {
  const dir = tree(files, { git, skip });
  const expected = expectedSources(files, skip);
  try {
    const run = spawnSync(process.execPath, [CLI, ...(args ?? [])], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ANS_CHECK_PI_BOUNDARY_ROOT: dir },
    });
    const result = { status: run.status, stdout: String(run.stdout), stderr: String(run.stderr) };
    // Every full-tree case confirms its fixtures were discovered, so a typo in
    // a path cannot pass as "clean". Named-path cases judge a subset instead.
    if (git && !args && expected > 0) {
      assert.match(result.stdout, new RegExp(`${expected} source files checked`), result.stdout + result.stderr);
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NAMED_FILE = "apps/mcp/test/contract.test.ts";

test("the allowlist is exactly the reviewed seams and levels", () => {
  assert.deepEqual([...ALLOWED.entries()].sort(), [...SCAFFOLD.entries()].sort());
  assert.deepEqual([...new Set(ALLOWED.values())].sort(), ["type", "value"],
    "a typoed level would silently behave like value");
  assert.deepEqual(allowlistOutOfScope(), [], "every entry is inside the scanned roots");
  assert.deepEqual(allowlistOutOfScope(["test/x.ts"]), ["test/x.ts"], "an entry the scan cannot see is rejected");
});

test("the current allowlist, discovered through Git, passes", () => {
  const run = check({}, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${ALLOWED.size} source files checked, 0 violations, ${ALLOWED.size} allowlisted`));
});

test("a direct import outside the list exits 1 and names the line", () => {
  const run = check({ "apps/mcp/src/chat.ts": 'import { createModels } from "@earendil-works/pi-ai";\n' }, { git: true });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /apps\/mcp\/src\/chat\.ts:1: direct import of @earendil-works\/pi-ai/);
});

test("a type-only allowlisted file that value-imports PI exits 1", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts": 'import { SessionManager } from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("a multi-line import type in a type-only allowlisted file passes", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts": 'import type {\n  SessionEntry,\n} from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${ALLOWED.size} source files checked, 0 violations`));
});

test("a namespace type import in a type-only allowlisted file passes", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts":
      'import type * as PiCodingAgentModule from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${ALLOWED.size} source files checked, 0 violations`));
});

test("a multi-line value import names its first line", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts":
      'import {\n  SessionManager,\n} from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("an inline type specifier in a type-only allowlisted file passes", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts": 'import { type SessionEntry } from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${ALLOWED.size} source files checked, 0 violations`));
});

test("a mixed inline type/value import in a type-only allowlisted file exits 1", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts": 'import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("a value import literally named type is not mistaken for a type import", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts": 'import { type as T } from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("a second static import on the same line is still checked", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts":
      'import type { SessionEntry } from "@earendil-works/pi-coding-agent"; import { SessionManager } from "@earendil-works/pi-coding-agent";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("a type import does not hide a dynamic value import on the same line", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts":
      'import type { SessionEntry } from "@earendil-works/pi-coding-agent"; export const load = () => import("@earendil-works/pi-coding-agent");\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout,
    /pi-session-record\.ts:1: value import of @earendil-works\/pi-coding-agent is not allowed in a type-only entry/);
});

test("a dynamic import in a type-only file stays a value import", () => {
  const run = check({
    "packages/kernel/src/pi-session-record.ts":
      'const m = { type: "chat", load: () => import("@earendil-works/pi-coding-agent") };\nconst load = () => import("@earendil-works/pi-coding-agent");\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal((run.stdout.match(/\[FAIL\]/g) ?? []).length, 2, "both value imports are reported");
});

test("a multi-line import outside the list is still seen", () => {
  const run = check({
    "packages/kernel/src/local.ts": 'import {\n  streamSimple,\n} from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /direct import of @earendil-works\/pi-ai/);
});

test("the reported line is the import's own line, not the one before it", () => {
  const run = check({
    "packages/kernel/src/late.ts": 'const one = 1;\nconst two = 2;\nimport { createModels } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /late\.ts:3: direct import of @earendil-works\/pi-ai/);
});

test("a string literal that merely names the package is not an import", () => {
  const run = check({
    "packages/kernel/src/const.ts": 'export const ORIGIN = "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("an export ... from is an import", () => {
  const run = check({
    "packages/kernel/src/reexport.ts": 'export { createModels } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /reexport\.ts:1: direct import of @earendil-works\/pi-ai/);
});

test("a dynamic import after an export is reported once, on its own line", () => {
  const run = check({
    "packages/kernel/src/loader.ts": 'export const load = () =>\n  import("@earendil-works/pi-ai");\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal((run.stdout.match(/\[FAIL\]/g) ?? []).length, 1, run.stdout);
  assert.match(run.stdout, /loader\.ts:2: direct import of @earendil-works\/pi-ai/);
});

test("a dynamic import() outside the list exits 1", () => {
  const run = check({
    "packages/kernel/src/lazy.ts": 'export async function load() { return import("@earendil-works/pi-ai"); }\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /lazy\.ts:1: direct import of @earendil-works\/pi-ai/);
});

test("test/ files may import real PI", () => {
  const run = check({ "apps/mcp/test/contract.test.ts": TYPE_IMPORT }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${ALLOWED.size} source files checked, 0 violations`));
});

test("an allowlisted file that no longer imports is a stale entry", () => {
  const run = check({ "packages/kernel/src/pi-sdk.ts": "export const nothing = 1;\n" }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /pi-sdk\.ts: allowlisted but no longer imports/);
});

test("a missing allowlisted file exits 2 instead of passing silently", () => {
  const run = check({}, { git: true, skip: ["packages/kernel/src/chat-attempt.ts"] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /chat-attempt\.ts: allowlisted file is missing/);
});

test("a Git tree with no source files refuses to pass", () => {
  const run = check({ "README.md": "# nothing here\n" }, { git: true, skip: [...SCAFFOLD.keys()] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no source files found/);
});

test("a commented-out import is not a direct import", () => {
  const run = check({
    "packages/kernel/src/note.ts": '// import { Model } from "@earendil-works/pi-ai";\nexport const x = 1;\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a block comment is stripped without moving the next import", () => {
  const run = check({
    "packages/kernel/src/block.ts": '/*\nimport { Model } from "@earendil-works/pi-ai";\n*/\nimport { createModels } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /block\.ts:4: direct import of @earendil-works\/pi-ai/);
});

test("a // inside a string does not hide what follows it", () => {
  const run = check({
    "packages/kernel/src/inline.ts": 'export const NOTE = "see // then import { Model } from \\"@earendil-works/pi-ai\\"";\nexport const lazy = () => import("@earendil-works/pi-ai");\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /inline\.ts:2: direct import of @earendil-works\/pi-ai/);
  assert.equal((run.stdout.match(/\[FAIL\]/g) ?? []).length, 1, "the quoted text is not an import");
});

test("a regex literal's quotes do not turn a commented import into an import", () => {
  // `/^"[^"]*"$/` has an odd number of quotes. The tokenizer resets string
  // state at a newline, so the commented import on line 2 stays out and the
  // real import on line 3 still matches.
  const run = check({
    "packages/kernel/src/quote.ts": 'export const unquote = (value: string) => value.replace(/^"[^"]*"$/g, "");\n// import { Model } from "@earendil-works/pi-ai";\nimport { createModels } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /quote\.ts:3: direct import of @earendil-works\/pi-ai/);
  assert.equal((run.stdout.match(/\[FAIL\]/g) ?? []).length, 1, "the commented import stays out");
});

test("a backtick in a regex literal does not hide a later import", () => {
  const run = check({
    "packages/kernel/src/backtick.ts": 'const RE = /`/;\nimport { Model } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /backtick\.ts:2: direct import of @earendil-works\/pi-ai/);
});

test("a semicolon-import inside a string is not an import", () => {
  const run = check({
    "packages/kernel/src/string.ts":
      'export const NOTE = "see below; import { Model } from \\"@earendil-works/pi-ai\\"";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a line-start comment after a quote in a regex literal stays a comment", () => {
  const run = check({
    "packages/kernel/src/keyword.ts": 'export function ok(value: string) {\n  return /^"[^"]*"$/.test(value);\n}\n// import { Model } from "@earendil-works/pi-ai";\nexport const x = 1;\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a string before a block comment does not stop the comment", () => {
  const run = check({
    "packages/kernel/src/string-comment.ts":
      'const m = "a/b[c"; /* import { Model } from "@earendil-works/pi-ai"; */\nconst n = "a/["; /* import { Model } from "@earendil-works/pi-ai"; */\nexport const x = 1;\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a regex class containing /* is a known false negative, not the guard working", () => {
  const run = check({
    "packages/kernel/src/regex-class.ts": 'const RE = /[/*`]/g;\nimport { Model } from "@earendil-works/pi-ai";\n',
  }, { git: true });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("discovery with no Git cannot run, and says so instead of passing", () => {
  const run = check({});
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /git ls-files failed/);
});

test("an inherited GIT_DIR does not decide which repository is scanned", (t) => {
  // The push gate exports GIT_DIR/GIT_WORK_TREE; honouring them would list the
  // decoy repository and never see the copy staged in this one.
  const root = tree({ "apps/mcp/src/chat.ts": 'import "@earendil-works/pi-ai";\n' }, { git: true });
  const decoy = tree({}, { git: true });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(decoy, { recursive: true, force: true });
  });
  const run = spawnSync(process.execPath, [CLI], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      ANS_CHECK_PI_BOUNDARY_ROOT: root,
      GIT_DIR: path.join(decoy, ".git"),
      GIT_WORK_TREE: decoy,
    },
  });
  assert.equal(run.status, 1, String(run.stderr) + String(run.stdout));
  assert.match(String(run.stdout), /apps\/mcp\/src\/chat\.ts:1: direct import/);
});

test("a named file outside the scanned roots is skipped and says nothing was judged", () => {
  const run = check({ [NAMED_FILE]: TYPE_IMPORT }, { args: [NAMED_FILE] });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /nothing to check/);
  assert.match(run.stderr, /nothing was judged/);
});

test("a named directory exits 2 instead of reporting nothing to check", () => {
  const run = check({}, { args: ["."] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /not a file/);
});

test("a static and a dynamic import of the same specifier on one line count once", () => {
  const run = check({
    "packages/kernel/src/twice.ts": 'import { Model } from "@earendil-works/pi-ai"; const lazy = () => import("@earendil-works/pi-ai");\n',
  }, { git: true });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal((run.stdout.match(/\[FAIL\]/g) ?? []).length, 1, "one seam, one report");
});

test("a named allowlisted file is checked without the rest of the tree", () => {
  const run = check({ "packages/kernel/src/chat-attempt.ts": "export const nothing = 1;\n" }, {
    args: ["packages/kernel/src/chat-attempt.ts"],
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /chat-attempt\.ts: allowlisted but no longer imports/);
});

test("a named file that is not there exits 2", () => {
  const run = check({}, { args: ["packages/kernel/src/missing.ts"] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no such file/);
});
