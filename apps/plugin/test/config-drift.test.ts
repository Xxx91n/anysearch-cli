// Generated-config drift — scripts/gen-claude-configs.mjs writes the Claude and
// Codex templates plus the plugin skeleton from one spec. This check
// regenerates them into a temp dir and compares every emitted file with the
// version committed in HEAD. The git walk lives in head-drift.ts, shared with
// the capability-doc check.
//
// Design: compare with HEAD, not the working tree — `pnpm test` from the repo
// root runs `gen:configs` before the tests (the build task), so a hand-edited
// file is overwritten and a worktree comparison always agrees. HEAD is the copy
// a build cannot wash. A file the generator emits but HEAD lacks fails here:
// commit the regenerated file.
//
// Without git or HEAD (a source tarball) the check skips and says why — it
// must not pass silently, because there is nothing to compare against.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { assertGeneratedMatchesHead, headAvailable, packageGitDir } from "./head-drift.js";

let passed = 0;
let skipped = 0;
let failed = 0;

/** A test that returns "skip" records a skip — it must not print PASS. */
function test(name: string, fn: () => "skip" | void) {
  try {
    if (fn() === "skip") { skipped++; console.log("  SKIP " + name); return; }
    passed++; console.log("  PASS " + name);
  }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = join(PLUGIN_ROOT, "..", "..");
const PLUGIN_GIT_DIR = packageGitDir(REPO_ROOT, PLUGIN_ROOT);

test("generated configs match HEAD byte for byte", () => {
  if (!headAvailable(REPO_ROOT)) {
    console.log("    no git or HEAD here (source tarball?) — nothing to compare the generator output against");
    return "skip";
  }
  const tmp = mkdtempSync(join(tmpdir(), "ans-gen-head-"));
  try {
    const run = spawnSync(process.execPath, [join(PLUGIN_ROOT, "scripts", "gen-claude-configs.mjs")], {
      encoding: "utf8",
      env: { ...process.env, ANS_GEN_OUT: tmp },
    });
    assert.equal(run.status, 0, "generator must run clean: " + run.stderr.slice(0, 200));
    assertGeneratedMatchesHead(tmp, REPO_ROOT, PLUGIN_GIT_DIR, "pnpm -C apps/plugin gen:configs");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

process.on("exit", () => {
  console.log("  config-drift: " + passed + " passed, " + skipped + " skipped, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
