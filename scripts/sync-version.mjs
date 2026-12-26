#!/usr/bin/env node
// Sync the root package.json version into every committed copy.
//
// Usage:
//   node scripts/sync-version.mjs            # copy the root version everywhere
//   node scripts/sync-version.mjs 0.3.0      # set the root version and every copy
//   node scripts/sync-version.mjs --check    # run check-version-lockstep
//
// Exit codes: 0 clean or written · 1 lockstep drift (both modes) · 2 could not run.
//
// `ANS_SYNC_VERSION_ROOT` retargets the write at another checkout; only the
// tests use it. The write targets mirror scripts/check-version-lockstep.mjs:
// every workspace manifest, the committed Claude plugin manifest, and the
// retriever's MCP_CLIENT_VERSION constant. The dsh plugin reads its own
// package.json at runtime, so it has no inline copy here.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isStrictSemVer, readRootVersion } from "./release-tag.mjs";
import { MCP_CONSTANT, mcpConstants, mcpFile, relative, versionTargets, workspaceManifests } from "./version-targets.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_SYNC_VERSION_ROOT
  ? path.resolve(process.env.ANS_SYNC_VERSION_ROOT)
  : SCRIPT_ROOT;

/** The file text with its one version target moved, or null when that target is missing. */
function withVersion(text, target, version) {
  if (target.kind === "json") {
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      return null;
    }
    if (!pkg || typeof pkg.version !== "string") return null;
    pkg.version = version;
    return JSON.stringify(pkg, null, 2) + "\n";
  }
  if (!MCP_CONSTANT.test(text)) return null;
  return text.replace(MCP_CONSTANT, "$1" + version + "$3");
}

/** The one drift gate: sync never re-implements what the lockstep check already enforces. */
function verify() {
  const result = spawnSync(process.execPath, [path.join(SCRIPT_ROOT, "scripts", "check-version-lockstep.mjs")], {
    stdio: "inherit",
    env: { ...process.env, ANS_CHECK_VERSION_LOCKSTEP_ROOT: ROOT },
  });
  if (result.error) {
    process.stderr.write("sync-version: cannot run check-version-lockstep: " + result.error.message + "\n");
    return 2;
  }
  return result.status ?? 2;
}

function run(argv) {
  const check = argv.includes("--check");
  const versionArgs = argv.filter((arg) => arg !== "--check");
  if (versionArgs.length > 1 || (check && versionArgs.length > 0)) {
    process.stderr.write("sync-version: usage: node scripts/sync-version.mjs [--check] [version]\n");
    return 2;
  }
  if (check) {
    // Design: check mode still validates the root version with the strict SemVer
    // judge before delegating to lockstep — lockstep only checks equality and would
    // pass a consistently bad version.
    const root = readRootVersion(ROOT);
    if (root.error) {
      process.stderr.write("sync-version: " + root.error + "\n");
      return 2;
    }
    if (!isStrictSemVer(root.version)) {
      process.stderr.write("sync-version: " + JSON.stringify(root.version) + " is not a version\n");
      return 2;
    }
    return verify();
  }

  let expected = versionArgs[0];
  if (!expected) {
    const root = readRootVersion(ROOT);
    if (root.error) {
      process.stderr.write("sync-version: " + root.error + "\n");
      return 2;
    }
    expected = root.version;
  }
  // Design: one strict SemVer judge shared with check-version-rules — validation
  // runs before any read/write, so a bad version never touches the disk.
  if (!isStrictSemVer(expected)) {
    process.stderr.write("sync-version: " + JSON.stringify(expected) + " is not a version\n");
    return 2;
  }

  const manifests = workspaceManifests(ROOT);
  if (manifests.length < 2) {
    process.stderr.write("sync-version: no workspace manifests found — refusing to pass with nothing checked\n");
    return 2;
  }

  // Refuse the one drift sync cannot write: a second MCP copy. Engines and the
  // rest of the lockstep rules run after the writes.
  const inline = mcpConstants(ROOT);
  for (const { file, message } of inline.unreadable) {
    process.stderr.write("sync-version: cannot read " + relative(ROOT, file) + ": " + message + "\n");
    return 2;
  }
  const canonicalMcp = mcpFile(ROOT);
  for (const { file } of inline.found) {
    if (file !== canonicalMcp) {
      process.stderr.write(
        "sync-version: second MCP_CLIENT_VERSION copy in " + relative(ROOT, file) +
        "; remove it before syncing\n",
      );
      return 2;
    }
  }

  // Read and validate every target before touching the disk, so a missing or
  // malformed file cannot leave a half-bumped checkout behind.
  const writes = [];
  for (const target of versionTargets(ROOT)) {
    let text;
    try {
      text = fs.readFileSync(target.file, "utf8");
    } catch (error) {
      process.stderr.write("sync-version: cannot read " + relative(ROOT, target.file) + ": " + error.message + "\n");
      return 2;
    }
    const next = withVersion(text, target, expected);
    if (next === null) {
      process.stderr.write("sync-version: no version field in " + relative(ROOT, target.file) + "\n");
      return 2;
    }
    if (next !== text) writes.push({ file: target.file, text: next });
  }

  const written = [];
  for (let i = 0; i < writes.length; i += 1) {
    const { file, text } = writes[i];
    try {
      fs.writeFileSync(file, text);
    } catch (error) {
      const pending = writes.slice(i).map((entry) => relative(ROOT, entry.file));
      process.stderr.write("sync-version: cannot write " + relative(ROOT, file) + ": " + error.message + "\n");
      process.stderr.write(
        "sync-version: written: " + (written.length ? written.join(", ") : "none") +
        "; not written: " + pending.join(", ") + "\n",
      );
      return 2;
    }
    written.push(relative(ROOT, file));
    process.stdout.write("updated " + relative(ROOT, file) + "\n");
  }
  process.stdout.write(writes.length + " file" + (writes.length === 1 ? "" : "s") + " updated to " + expected + "\n");
  return verify();
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  process.stderr.write("sync-version: cannot sync the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
