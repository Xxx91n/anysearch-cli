// Generated-config drift — scripts/gen-claude-configs.mjs writes the four host
// hook templates plus the plugin skeleton from src/host-catalog.ts. This check
// regenerates them into a temp dir and compares every emitted file with the
// version committed in HEAD. The comparison contract lives in head-drift.ts,
// shared with the capability-doc check; a file the generator emits but HEAD
// lacks fails here, so commit the regenerated file.
//
// Without git or HEAD (a source tarball) the check skips and says why — it
// must not pass silently, because there is nothing to compare against.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { assertGeneratedMatchesHead, generatedFiles, headAvailable, packageGitDir } from "./head-drift.js";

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
const GENERATOR = join(PLUGIN_ROOT, "scripts", "gen-claude-configs.mjs");

/** Every file the generator must emit. Pinned so silently dropping a host fails here too. */
const GENERATED_FILES = [
  "configs/claude/hooks.json",
  "configs/codex/hooks.json",
  "configs/codebuddy/hooks.json",
  "configs/antigravity/hooks.json",
  "hooks/hooks.json",
  ".claude-plugin/plugin.json",
  ".mcp.json",
];

/** The workspace tsx loader, resolved through the package — the generator imports a .ts table. */
function tsxLoader(): string {
  const fromPackage = createRequire(join(PLUGIN_ROOT, "package.json"));
  return pathToFileURL(fromPackage.resolve("tsx")).href;
}

test("generated configs match HEAD byte for byte", () => {
  if (!headAvailable(REPO_ROOT)) {
    console.log("    no git or HEAD here (source tarball?) — nothing to compare the generator output against");
    return "skip";
  }
  const tmp = mkdtempSync(join(tmpdir(), "ans-gen-head-"));
  try {
    const loader = tsxLoader();
    const run = spawnSync(process.execPath, ["--import", loader, GENERATOR], {
      cwd: PLUGIN_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ANS_GEN_OUT: tmp },
    });
    assert.equal(run.status, 0, "generator must run clean: " + String(run.stderr || "").slice(0, 300));
    assert.deepEqual(generatedFiles(tmp), [...GENERATED_FILES].sort(),
      "the generator must emit all four host templates plus the Claude plugin skeleton");
    assertGeneratedMatchesHead(tmp, REPO_ROOT, PLUGIN_GIT_DIR, "pnpm -C apps/plugin gen:configs");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

process.on("exit", () => {
  console.log("  config-drift: " + passed + " passed, " + skipped + " skipped, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
