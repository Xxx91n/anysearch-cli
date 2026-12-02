// Shared plumbing for the generator drift checks: compare what a generator
// writes with the same files in HEAD. config-drift.test.ts and
// capability-drift.test.ts differ only in the command they run, so the git
// walk, the temp-dir file list and the byte comparison live here once.
//
// Design: compare with HEAD, not the working tree — `pnpm test` from the repo
// root builds first and that build regenerates these files, so a worktree
// comparison always agrees. HEAD is the copy a build cannot wash.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";

/** Is there a HEAD to compare against? A source tarball has none. */
export function headAvailable(repoRoot: string): boolean {
  const r = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  return !r.error && r.status === 0;
}

/** The package's directory as git knows it, e.g. "apps/plugin" (never a drive path). */
export function packageGitDir(repoRoot: string, packageRoot: string): string {
  return relative(repoRoot, packageRoot).split(sep).join("/");
}

function gitShow(repoRoot: string, gitDir: string, relPath: string): { ok: boolean; bytes?: Buffer } {
  const r = spawnSync("git", ["show", "HEAD:" + gitDir + "/" + relPath], { cwd: repoRoot });
  return r.error || r.status !== 0 ? { ok: false } : { ok: true, bytes: r.stdout };
}

/** Every file under outDir, as a forward-slash path relative to outDir. */
export function generatedFiles(outDir: string): string[] {
  return readdirSync(outDir, { recursive: true })
    .map(String)
    .filter((rel) => statSync(join(outDir, rel)).isFile())
    .map((rel) => rel.split("\\").join("/"))
    .sort();
}

/**
 * Assert every file the generator wrote equals HEAD. `regenerateHint` is the
 * command a person runs to fix a drift; the file is named in every message.
 */
export function assertGeneratedMatchesHead(
  outDir: string,
  repoRoot: string,
  gitDir: string,
  regenerateHint: string,
): void {
  const files = generatedFiles(outDir);
  assert.ok(files.length > 0, "generator produced no files");
  for (const file of files) {
    const committed = gitShow(repoRoot, gitDir, file);
    assert.ok(committed.ok, file + " is generated but not committed — add it to the commit");
    const bytes = committed.bytes;
    assert.ok(bytes, file + " exists in HEAD but its bytes could not be read");
    assert.ok(
      bytes.equals(readFileSync(join(outDir, file))),
      file + " drifted from HEAD — regenerate it (" + regenerateHint + ") and commit the change",
    );
  }
}
