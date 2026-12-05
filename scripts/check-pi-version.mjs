#!/usr/bin/env node
// PI version gate: one approved version, declared once.
//
// `catalog` in pnpm-workspace.yaml is the only source of the approved PI
// version. Every workspace manifest that declares one of the four direct PI
// packages must say `catalog:`, `overrides` must pin the same four names to
// `catalog:`, and pnpm-lock.yaml must resolve every reference to that same base
// version. The ten manifest declarations are also part of the pin: removing one
// is a change the gate should see, not a silent shrink of the surface it
// watches.
//
// Usage:
//   node scripts/check-pi-version.mjs
//
// Exit codes: 0 clean · 1 drift · 2 the check could not run, or found nothing
// to check.
//
// `ANS_CHECK_PI_VERSION_ROOT` retargets the scan at another checkout; only the
// tests use it. It is a tripwire, not a proof: it reads the four names in two
// dependency fields and the lockfile's overrides, importer and snapshot shapes,
// and `pnpm install` is what actually proves the tree installs.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_PI_VERSION_ROOT
  ? path.resolve(process.env.ANS_CHECK_PI_VERSION_ROOT)
  : SCRIPT_ROOT;

const PI_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-telemetry",
];

/**
 * The declarations the gate keeps in place: four manifests, ten lines. Values
 * are the package names each manifest depends on, in either dependency field.
 */
const PINNED = new Map([
  ["apps/cli/package.json", ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]],
  ["apps/mcp/package.json", ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]],
  ["packages/kernel/package.json", ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]],
  ["packages/store/package.json", ["@earendil-works/pi-telemetry"]],
]);
const PINNED_COUNT = [...PINNED.values()].reduce((sum, names) => sum + names.length, 0);
// PI declarations live in these two fields; the pin does not police where a
// package might move them (peer/optional) by design.
const DEP_FIELDS = ["dependencies", "devDependencies"];
// The same discovery shape check-version-lockstep uses: apps/* and packages/*.
// A new top-level workspace glob has to be added here too.
const WORKSPACE_DIRS = ["apps", "packages"];
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function isFile(file) {
  return Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

/** Every workspace manifest, the same discovery shape the lockstep check uses. */
function workspaceManifests() {
  const manifests = [];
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
  return manifests.sort();
}

/** An unquoted scalar: `'catalog:'` → `catalog:`, `<version> # note` → `<version>`. */
function scalar(raw) {
  let value = raw.replace(/\s+#.*$/, "").trim();
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    value = value.slice(1, -1);
  }
  return value;
}

/**
 * A top-level mapping block (`catalog:` / `overrides:`) as name → scalar.
 * Returns null when the key is absent. Nested mappings are not this shape and
 * are skipped; the two blocks the gate reads are flat by design.
 */
function topLevelMap(text, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp("^" + key + ":\\s*(?:#.*)?$").test(line));
  if (start === -1) return null;
  const entries = new Map();
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) break;
    const match = line.match(/^\s+(?:'([^']+)'|"([^"]+)"|([^\s:#][^:]*?)):\s*(.*)$/);
    if (!match) continue;
    const name = (match[1] ?? match[2] ?? match[3]).trim();
    const value = scalar(match[4]);
    if (value === "") continue;
    entries.set(name, value);
  }
  return entries;
}

/** `<version>(peer@x)` → `<version>`; the peer suffixes are the allowed variants. */
function baseVersion(resolved) {
  return String(resolved ?? "").split("(")[0].trim();
}

/**
 * Every `name@version` reference in the lockfile (package keys, snapshot keys),
 * as version → count. Importer fields name their dependency separately, so they
 * are read by lockfileImporters(), not here.
 */
function lockfileVersions(text, name) {
  const counts = new Map();
  const needle = name + "@";
  let at = text.indexOf(needle);
  while (at !== -1) {
    let end = at + needle.length;
    while (end < text.length && /[0-9A-Za-z.+-]/.test(text[end])) end += 1;
    const version = text.slice(at + needle.length, end);
    if (VERSION.test(version)) counts.set(version, (counts.get(version) ?? 0) + 1);
    at = text.indexOf(needle, at + needle.length);
  }
  return counts;
}

/**
 * `importers` from the lockfile: importer path → package name → { specifier,
 * version }. Only the dependency sections are read; peer variants live in the
 * version value and are kept whole.
 */
function lockfileImporters(text) {
  const importers = new Map();
  let section = "";
  let importer = null;
  let packageName = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (!/^\s/.test(raw)) {
      section = raw.replace(/:.*$/, "");
      importer = null;
      packageName = null;
      continue;
    }
    if (section !== "importers") continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 2 && line.endsWith(":")) {
      importer = scalar(line.slice(0, -1).trim());
      importers.set(importer, new Map());
      packageName = null;
      continue;
    }
    if (indent === 4 && /^[A-Za-z][\w-]*:$/.test(line)) {
      packageName = null;
      continue;
    }
    if (indent === 6 && line.endsWith(":")) {
      packageName = scalar(line.slice(0, -1).trim());
      if (importer !== null && importers.has(importer)) {
        importers.get(importer).set(packageName, {});
      }
      continue;
    }
    if (indent === 8 && packageName !== null && importer !== null) {
      const entry = importers.get(importer)?.get(packageName);
      const match = line.match(/^(specifier|version):\s*(.+)$/);
      if (entry && match) entry[match[1]] = scalar(match[2]);
    }
  }
  return importers;
}

/**
 * Dependency edges inside the `snapshots:` section: package name → the versions
 * the edges name. Peer ranges are not edges and are not read; a PI package
 * listed here at a second version is drift even though no package key changed.
 */
function lockfileEdges(text) {
  const edges = new Map();
  let section = "";
  let inDependencies = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (!/^\s/.test(raw)) {
      section = raw.replace(/:.*$/, "");
      inDependencies = false;
      continue;
    }
    if (section !== "snapshots") continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 2) {
      inDependencies = false;
      continue;
    }
    if (indent === 4) {
      inDependencies = /^(?:dependencies|optionalDependencies):$/.test(line);
      continue;
    }
    if (indent !== 6 || !inDependencies) continue;
    const match = line.match(/^'?([^':]+)'?:\s*(.+)$/);
    if (!match) continue;
    const name = match[1].trim();
    if (!PI_PACKAGES.includes(name)) continue;
    if (!edges.has(name)) edges.set(name, new Set());
    edges.get(name).add(baseVersion(scalar(match[2])));
  }
  return edges;
}

/**
 * PI declarations in one manifest: name → { field, value }, plus any name that
 * appears in both dependency fields. A duplicate is reported as drift: one
 * declaration is the shape the gate pins, and a second value would otherwise be
 * overwritten and never checked.
 */
function declarationsOf(pkg) {
  const declared = new Map();
  const duplicates = [];
  for (const field of DEP_FIELDS) {
    const deps = pkg?.[field];
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const name of PI_PACKAGES) {
      if (!(name in deps)) continue;
      const first = declared.get(name);
      if (first) {
        duplicates.push({ name, first: first.field, second: field });
        continue;
      }
      declared.set(name, { field, value: String(deps[name]) });
    }
  }
  return { declared, duplicates };
}

function run() {
  const violations = [];
  const report = () => {
    for (const line of violations) process.stdout.write("[FAIL] " + line + "\n");
  };
  // Design: every cannot-run path reports what it already found before it
  // returns 2.
  const bail = (lines) => {
    report();
    for (const line of [].concat(lines)) process.stderr.write("check-pi-version: " + line + "\n");
    return 2;
  };

  let workspaceText;
  try {
    workspaceText = fs.readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8");
  } catch (error) {
    return bail("cannot read pnpm-workspace.yaml: " + error.message);
  }

  const catalog = topLevelMap(workspaceText, "catalog");
  if (catalog === null) {
    return bail("pnpm-workspace.yaml has no catalog: block — nothing approves a PI version");
  }

  const approved = new Map();
  const errors = [];
  for (const name of PI_PACKAGES) {
    if (!catalog.has(name)) {
      errors.push("pnpm-workspace.yaml: catalog has no " + name + " entry — nothing approves its version");
      continue;
    }
    const version = catalog.get(name);
    if (!VERSION.test(version)) {
      errors.push("pnpm-workspace.yaml: catalog." + name + " is not a version (" + version + ")");
      continue;
    }
    approved.set(name, version);
  }
  if (errors.length > 0) {
    return bail(errors);
  }
  const versions = new Set(approved.values());
  if (versions.size !== 1) {
    const [first, firstVersion] = approved.entries().next().value;
    for (const [name, version] of approved) {
      if (version === firstVersion) continue;
      process.stdout.write(
        "[FAIL] pnpm-workspace.yaml: catalog." + name + " is " + version +
        " while catalog." + first + " is " + firstVersion +
        " — the four PI packages must share one approved version\n",
      );
    }
    process.stdout.write("the catalog disagrees with itself — fix the approved version before the rest can be checked\n");
    return 1;
  }
  const approvedVersion = approved.values().next().value;

  const overrides = topLevelMap(workspaceText, "overrides");
  for (const name of PI_PACKAGES) {
    const value = overrides?.get(name);
    if (value === undefined) {
      violations.push("pnpm-workspace.yaml: overrides has no " + name + " entry — must be \"catalog:\"");
    } else if (value !== "catalog:") {
      violations.push("pnpm-workspace.yaml: overrides." + name + " is \"" + value + "\" — must be \"catalog:\"");
    }
  }

  let manifests = [];
  try {
    manifests = workspaceManifests();
  } catch (error) {
    return bail("cannot list the workspace packages: " + error.message);
  }

  let declarationCount = 0;
  const declaredByManifest = new Map();
  for (const file of manifests) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      errors.push(relative(file) + ": " + error.message);
      continue;
    }
    const { declared, duplicates } = declarationsOf(pkg);
    for (const duplicate of duplicates) {
      violations.push(
        relative(file) + ": " + duplicate.name +
        " is declared in both " + duplicate.first + " and " + duplicate.second + " — keep one declaration",
      );
    }
    if (declared.size === 0) continue;
    declaredByManifest.set(relative(file), declared);
    declarationCount += declared.size;
    for (const [name, entry] of declared) {
      if (entry.value !== "catalog:") {
        violations.push(relative(file) + ": " + entry.field + "." + name + " is \"" + entry.value + "\" — must be \"catalog:\"");
      }
    }
  }
  if (errors.length > 0) {
    return bail(errors);
  }
  for (const [file, names] of PINNED) {
    const declared = declaredByManifest.get(file) ?? new Map();
    for (const name of names) {
      if (!declared.has(name)) violations.push(file + ": " + name + " is not declared (expected \"catalog:\")");
    }
  }
  if (declarationCount === 0) {
    return bail("no PI declaration found in any workspace manifest — refusing to pass with nothing checked");
  }

  let lockText;
  try {
    lockText = fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
  } catch (error) {
    return bail("cannot read pnpm-lock.yaml: " + error.message);
  }
  // pnpm writes the lockfile as two YAML documents: packageManager dependencies
  // first, the workspace tree second. The gate reads the last one, so a decoy
  // overrides/importers block in the first document cannot answer for it.
  const workspaceLock = lockText.split(/^---$/m).pop();

  const references = new Map();
  let referenceCount = 0;
  for (const name of PI_PACKAGES) {
    const counts = lockfileVersions(workspaceLock, name);
    references.set(name, counts);
    for (const count of counts.values()) referenceCount += count;
  }
  if (referenceCount === 0) {
    return bail("no @earendil-works/pi-* entry in pnpm-lock.yaml — refusing to pass with nothing checked");
  }

  const lockfileOverrides = topLevelMap(workspaceLock, "overrides");
  for (const name of PI_PACKAGES) {
    const value = lockfileOverrides?.get(name);
    if (value === undefined) {
      violations.push("pnpm-lock.yaml: overrides has no " + name + " entry — pnpm must record the workspace override");
    } else if (value !== approvedVersion) {
      violations.push("pnpm-lock.yaml: overrides." + name + " is " + value + " — catalog says " + approvedVersion);
    }
  }

  const importers = lockfileImporters(workspaceLock);
  for (const [file, declared] of declaredByManifest) {
    const importerPath = file.replace(/\/package\.json$/, "");
    const importer = importers.get(importerPath);
    if (!importer) {
      violations.push("pnpm-lock.yaml: importers[\"" + importerPath + "\"] is missing — the manifest declares PI");
      continue;
    }
    for (const [name] of declared) {
      const locked = importer.get(name);
      if (!locked) {
        violations.push("pnpm-lock.yaml: importers[\"" + importerPath + "\"]." + name + " is missing — the manifest declares it");
        continue;
      }
      if (locked.specifier !== approvedVersion) {
        violations.push(
          "pnpm-lock.yaml: importers[\"" + importerPath + "\"].specifier for " + name +
          " is " + (locked.specifier ?? "(none)") + " — catalog says " + approvedVersion,
        );
      }
      if (baseVersion(locked.version) !== approvedVersion) {
        violations.push(
          "pnpm-lock.yaml: importers[\"" + importerPath + "\"].version for " + name +
          " resolves to " + (locked.version ?? "(none)") + " — catalog says " + approvedVersion,
        );
      }
    }
  }

  const edges = lockfileEdges(workspaceLock);
  for (const name of PI_PACKAGES) {
    for (const version of edges.get(name) ?? []) {
      if (version !== approvedVersion) {
        violations.push("pnpm-lock.yaml: a snapshot depends on " + name + "@" + version + " — catalog says " + approvedVersion);
      }
    }
  }

  for (const name of PI_PACKAGES) {
    const counts = references.get(name);
    if (counts.size === 0) {
      violations.push("pnpm-lock.yaml: no " + name + " entry — the manifests declare it");
      continue;
    }
    for (const version of counts.keys()) {
      if (version !== approvedVersion) {
        violations.push("pnpm-lock.yaml: " + name + " resolves to " + version + " — catalog says " + approvedVersion);
      }
    }
  }

  report();
  process.stdout.write(
    manifests.length + " workspace manifests, " + declarationCount + " PI declarations (" + PINNED_COUNT + " pinned), " +
    PI_PACKAGES.length + " catalog entries, " + PI_PACKAGES.length + " overrides, " +
    referenceCount + " lockfile references, " + violations.length + " violation" + (violations.length === 1 ? "" : "s") + "\n",
  );
  return violations.length === 0 ? 0 : 1;
}

process.exitCode = run();
