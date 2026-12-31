// #1127 — dependency boundary for the thin stdio bridge.
//
// The bridge may load only Node builtins and builtins-only store/kernel
// subpaths: no engine, SQLite, MCP SDK, express, kernel/store barrels,
// providers or pi-ai. This scans the import graph reachable from the entry's
// bridge path (index.ts static imports + the bridge module's full imports) and
// recursively checks that every allowed workspace subpath is builtins-only.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const MCP_SRC = join(HERE, "..", "src");
const ENTRY = join(MCP_SRC, "index.ts");
const BRIDGE = join(MCP_SRC, "bridge", "index.ts");

const PACKAGES: Record<string, string> = {
  "@anysearch-cli/store": join(REPO_ROOT, "packages", "store"),
  "@anysearch-cli/kernel": join(REPO_ROOT, "packages", "kernel"),
  "@anysearch-cli/retriever": join(REPO_ROOT, "packages", "retriever"),
};

// Builtins-only subpaths the bridge path may load: the spec's allowlist plus
// the discovery/loopback/neutral-dir leaves the bridge needs (all documented
// builtins-only in their headers). Barrels (store/kernel roots) stay banned.
const ALLOWED_WORKSPACE_SUBPATHS: Record<string, true> = {
  "@anysearch-cli/kernel/wire-headers": true,
  "@anysearch-cli/retriever/num": true,
  "@anysearch-cli/store/local-service": true,
  "@anysearch-cli/store/paths": true,
  "@anysearch-cli/store/process-liveness": true,
  "@anysearch-cli/store/project-context": true,
  "@anysearch-cli/store/mcp-server-registry": true,
  "@anysearch-cli/store/loopback": true,
  "@anysearch-cli/store/mcp-neutral": true,
};

function repoPath(file: string): string {
  return relative(REPO_ROOT, file).split(sep).join("/");
}

function moduleSpecifiers(file: string, followDynamic: boolean): string[] {
  const text = readFileSync(file, "utf8");
  const specs = new Set<string>();
  for (const match of text.matchAll(/\bfrom\s+["']([^"']+)["']/g)) specs.add(match[1]!);
  for (const match of text.matchAll(/\bimport\s+["']([^"']+)["']/g)) specs.add(match[1]!);
  if (followDynamic) {
    for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.add(match[1]!);
    for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.add(match[1]!);
  }
  return [...specs];
}

function localTarget(file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const raw = resolve(dirname(file), specifier);
  if (raw.endsWith(".js")) {
    const ts = raw.slice(0, -3) + ".ts";
    if (existsSync(ts)) return ts;
  }
  return raw;
}

function workspaceTarget(specifier: string): string | null {
  const match = /^(@anysearch-cli\/[^/]+)(?:\/(.+))?$/.exec(specifier);
  if (!match) return null;
  const pkgRoot = PACKAGES[match[1]!];
  if (!pkgRoot) return null;
  const pkgJson = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as { exports?: Record<string, unknown> };
  const key = match[2] ? "./" + match[2] : ".";
  let value: unknown = pkgJson.exports?.[key];
  while (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    value = record.default ?? record.import ?? Object.values(record)[0];
  }
  return typeof value === "string" ? resolve(pkgRoot, value) : null;
}

interface ScanRoot {
  file: string;
  followDynamic: boolean;
}

function scan(roots: ScanRoot[]): {
  files: string[];
  external: string[];
  violations: string[];
} {
  const seen = new Map<string, boolean>();
  const external = new Set<string>();
  const violations: string[] = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const item = queue.pop()!;
    if (!existsSync(item.file)) {
      violations.push(repoPath(item.file) + ": file not found");
      continue;
    }
    const previous = seen.get(item.file);
    if (previous === true || (previous === false && !item.followDynamic)) continue;
    seen.set(item.file, item.followDynamic || previous === true);
    for (const specifier of moduleSpecifiers(item.file, item.followDynamic)) {
      if (specifier.startsWith("node:")) {
        external.add(specifier);
        continue;
      }
      const local = localTarget(item.file, specifier);
      if (local) {
        queue.push({ file: local, followDynamic: item.followDynamic });
        continue;
      }
      if (ALLOWED_WORKSPACE_SUBPATHS[specifier] === true) {
        external.add(specifier);
        const target = workspaceTarget(specifier);
        if (!target) {
          violations.push(repoPath(item.file) + ": cannot resolve allowed subpath " + specifier);
        } else {
          queue.push({ file: target, followDynamic: true });
        }
        continue;
      }
      violations.push(repoPath(item.file) + ": imports disallowed module " + specifier);
    }
  }
  return { files: [...seen.keys()], external: [...external], violations };
}

test("bridge import graph loads only Node builtins and builtins-only subpaths", () => {
  // Entry: static imports only (the non-bridge dynamic import is out of this
  // graph). Bridge: static + dynamic, so nothing can smuggle in a heavy module.
  const result = scan([
    { file: ENTRY, followDynamic: false },
    { file: BRIDGE, followDynamic: true },
  ]);
  assert.deepEqual(result.violations, [], "bridge path must stay inside the allowed boundary");
  const files = result.files.map(repoPath);
  assert.ok(files.includes("apps/mcp/src/index.ts"), "entry is in the graph");
  assert.ok(files.includes("apps/mcp/src/cli-args.ts"), "entry parses args via cli-args");
  assert.ok(files.includes("apps/mcp/src/bridge/index.ts"), "bridge module is in the graph");
  for (const forbidden of [
    "apps/mcp/src/entry-server.ts",
    "apps/mcp/src/entry-http.ts",
    "apps/mcp/src/server.ts",
    "apps/mcp/src/http.ts",
    "apps/mcp/src/daemon.ts",
  ]) {
    assert.ok(!files.includes(forbidden), forbidden + " must not be reachable from the bridge path");
  }
  assert.ok(result.external.includes("node:child_process"), "bridge uses Node builtins");
  assert.ok(files.includes("apps/mcp/src/daemon-env.ts"), "bridge shares the path-anchor helper");
  assert.ok(result.external.includes("@anysearch-cli/store/local-service"), "bridge reads the domain/token seam");
  assert.ok(result.external.includes("@anysearch-cli/kernel/wire-headers"), "bridge encodes x-ans-project");
});

test("no MCP SDK, express, zod, provider or native module enters the bridge path", () => {
  const result = scan([
    { file: ENTRY, followDynamic: false },
    { file: BRIDGE, followDynamic: true },
  ]);
  const heavy = result.external.filter((specifier) =>
    specifier.startsWith("@modelcontextprotocol/") ||
    specifier === "express" ||
    specifier === "zod" ||
    specifier === "better-sqlite3" ||
    specifier === "smol-toml" ||
    specifier.startsWith("@earendil-works/") ||
    specifier.startsWith("@tavily/") ||
    specifier === "exa-js" ||
    specifier === "@anysearch-cli/kernel" ||
    specifier === "@anysearch-cli/store" ||
    specifier === "@anysearch-cli/retriever" ||
    specifier === "@anysearch-cli/plugin" ||
    specifier === "@anysearch-cli/embedding",
  );
  assert.deepEqual(heavy, [], "bridge must not load heavy product modules");
});
