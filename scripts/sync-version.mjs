#!/usr/bin/env node
// Sync the root package.json version into every committed copy.
//
// Usage:
//   node scripts/sync-version.mjs            # copy the root version everywhere
//   node scripts/sync-version.mjs 0.3.0      # set the root version and every copy
//   node scripts/sync-version.mjs --check    # fail (1) when a copy drifts
//
// Exit codes: 0 clean or written · 1 drift under --check · 2 could not run.
//
// `ANS_SYNC_VERSION_ROOT` retargets the write at another checkout; only the
// tests use it. The targets mirror scripts/check-version-lockstep.mjs: every
// workspace manifest, the committed Claude plugin manifest, and the retriever's
// MCP_CLIENT_VERSION constant. The dsh plugin reads its own package.json at
// runtime, so it has no inline copy here.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readRootVersion } from "./release-tag.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_SYNC_VERSION_ROOT
  ? path.resolve(process.env.ANS_SYNC_VERSION_ROOT)
  : SCRIPT_ROOT;
const WORKSPACE_DIRS = ["apps", "packages"];
const PLUGIN_MANIFEST = path.join(ROOT, "apps", "plugin", ".claude-plugin", "plugin.json");
const MCP_FILE = path.join(ROOT, "packages", "retriever", "src", "providers", "provider-facts.ts");
const MCP_CONSTANT = /(export const MCP_CLIENT_VERSION\s*=\s*["'])[^"']+(["'])/;

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function isFile(file) {
  return Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

/** Root first, then every apps/* and packages/* directory that holds a manifest. */
function workspaceManifests() {
  const manifests = [path.join(ROOT, "package.json")];
  for (const group of WORKSPACE_DIRS) {
    const dir = path.join(ROOT, group);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, "package.json");
      if (isFile(file)) manifests.push(file);
    }
  }
  return manifests;
}

function targets(manifests) {
  const list = manifests.map((file) => ({ file, kind: "json" }));
  list.push({ file: PLUGIN_MANIFEST, kind: "json" });
  list.push({ file: MCP_FILE, kind: "text" });
  return list;
}

/** The file text with one top-level version field moved, or null when it cannot be found. */
function withVersion(text, target, version) {
  const pattern = target.kind === "json" ? /("version"\s*:\s*")[^"]*(")/ : MCP_CONSTANT;
  if (!pattern.test(text)) return null;
  return text.replace(pattern, "$1" + version + "$2");
}

function run(argv) {
  const check = argv.includes("--check");
  const versionArgs = argv.filter((arg) => arg !== "--check");
  if (versionArgs.length > 1 || (check && versionArgs.length > 0)) {
    process.stderr.write("sync-version: usage: node scripts/sync-version.mjs [--check] [version]\n");
    return 2;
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
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(expected)) {
    process.stderr.write("sync-version: " + JSON.stringify(expected) + " is not a version\n");
    return 2;
  }

  const manifests = workspaceManifests();
  if (manifests.length < 2) {
    process.stderr.write("sync-version: no workspace manifests found — refusing to pass with nothing checked\n");
    return 2;
  }
  const list = targets(manifests);

  let changed = 0;
  let drift = 0;
  for (const target of list) {
    let text;
    try {
      text = fs.readFileSync(target.file, "utf8");
    } catch (error) {
      process.stderr.write("sync-version: cannot read " + relative(target.file) + ": " + error.message + "\n");
      return 2;
    }
    const next = withVersion(text, target, expected);
    if (next === null) {
      process.stderr.write("sync-version: no version field in " + relative(target.file) + "\n");
      return 2;
    }
    if (next === text) continue;
    if (check) {
      drift += 1;
      process.stdout.write("[FAIL] " + relative(target.file) + ": version != " + JSON.stringify(expected) + "\n");
      continue;
    }
    fs.writeFileSync(target.file, next);
    changed += 1;
    process.stdout.write("updated " + relative(target.file) + "\n");
  }

  if (check) {
    process.stdout.write(
      list.length + " version targets checked, " + drift + " drift" + (drift === 1 ? "" : "s") + "\n",
    );
    return drift === 0 ? 0 : 1;
  }

  const verify = spawnSync(process.execPath, [path.join(SCRIPT_ROOT, "scripts", "check-version-lockstep.mjs")], {
    encoding: "utf8",
    env: { ...process.env, ANS_CHECK_VERSION_LOCKSTEP_ROOT: ROOT },
  });
  if (verify.status !== 0) {
    process.stderr.write(String(verify.stdout || "") + String(verify.stderr || ""));
    process.stderr.write("sync-version: lockstep check failed after writing\n");
    return verify.status ?? 2;
  }
  process.stdout.write(changed + " file" + (changed === 1 ? "" : "s") + " updated to " + expected + "\n");
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  process.stderr.write("sync-version: cannot read the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
