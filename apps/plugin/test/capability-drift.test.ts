// Capability-doc drift — scripts/gen-capability-docs.mjs rewrites the
// ## Tools and ## Decision tree sections of skills/ans/SKILL.md plus the
// ## Tool whitelist section of AGENTS.md from src/capabilities.ts. This check
// runs the generator into a temp dir and compares every file it wrote with HEAD.
//
// Design: compare with HEAD, not the working tree — `pnpm test` from the repo
// root builds first and that build regenerates these files, so a worktree
// comparison always agrees. HEAD is the copy a build cannot wash. A file the
// generator writes but HEAD lacks fails here: commit the regenerated file.
//
// Without git or HEAD (a source tarball) the check skips and says why — it must
// not pass silently, because there is nothing to compare against.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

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
// The directory git knows this package by, e.g. "apps/plugin" (never a drive path).
const PLUGIN_GIT_DIR = relative(REPO_ROOT, PLUGIN_ROOT).split(sep).join("/");
const GENERATOR = join(PLUGIN_ROOT, "scripts", "gen-capability-docs.mjs");

function headAvailable(): boolean {
  const r = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" });
  return !r.error && r.status === 0;
}

function gitShow(relPath: string): { ok: boolean; bytes?: Buffer } {
  const r = spawnSync("git", ["show", "HEAD:" + PLUGIN_GIT_DIR + "/" + relPath], { cwd: REPO_ROOT });
  return r.error || r.status !== 0 ? { ok: false } : { ok: true, bytes: r.stdout };
}

/** The workspace tsx loader, resolved through the package — the generator imports a .ts table. */
function tsxLoader(): string {
  const fromPackage = createRequire(join(PLUGIN_ROOT, "package.json"));
  return pathToFileURL(fromPackage.resolve("tsx")).href;
}

test("generated capability docs match HEAD byte for byte", () => {
  if (!headAvailable()) {
    console.log("    no git or HEAD here (source tarball?) — nothing to compare the generator output against");
    return "skip";
  }
  const tmp = mkdtempSync(join(tmpdir(), "ans-capability-gen-"));
  try {
    let loader;
    try {
      loader = tsxLoader();
    } catch (error) {
      assert.fail("cannot find the workspace tsx package: " + (error instanceof Error ? error.message : String(error)));
    }
    const run = spawnSync(process.execPath, ["--import", loader, GENERATOR], {
      cwd: PLUGIN_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ANS_GEN_OUT: tmp },
    });
    assert.equal(run.status, 0, "generator must run clean: " + String(run.stderr || "").slice(0, 300));
    // The file list comes from what the generator actually wrote, so a new
    // generated document is covered without editing this test.
    const files = readdirSync(tmp, { recursive: true })
      .map(String)
      .filter((rel) => statSync(join(tmp, rel)).isFile())
      .map((rel) => rel.split("\\").join("/"))
      .sort();
    assert.ok(files.length > 0, "generator produced no files");
    for (const file of files) {
      const committed = gitShow(file);
      assert.ok(committed.ok, file + " is generated but not committed — add it to the commit");
      const bytes = committed.bytes;
      assert.ok(bytes, file + " headline exists but its bytes could not be read from HEAD");
      assert.ok(
        bytes.equals(readFileSync(join(tmp, file))),
        file + " drifted from HEAD — regenerate it (pnpm -C apps/plugin gen:capability-docs) and commit the change",
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

process.on("exit", () => {
  console.log("  capability-drift: " + passed + " passed, " + skipped + " skipped, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
