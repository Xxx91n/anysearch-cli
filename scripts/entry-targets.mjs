// scripts/entry-targets.mjs
// Entry files a packed manifest declares: main/module/types, bin, and every
// string value under exports. The step-5 gate asserts each one exists, so a
// pack that skipped the workspace build cannot pass with no code inside.
//
// Design: assert every non-source target, not a dist/lib whitelist — a future
// build dir must not silently fall out of the gate.
//
// Source type pointers (./src/...) are excluded from main/module/types/exports:
// apps/plugin lists only src/capabilities.ts under `files`, so src/index.ts is
// deliberately absent from its tarball; kernel/store/retriever and embedding
// point exports at src in their working manifests (embedding's publishConfig
// rewrites it to dist before packing). `bin` is a runtime entry, never a type
// pointer, so it is kept even under src/. Everything else — dist, lib, bin, a
// root-level asset, a future build dir — is part of the shipped contract.
//
// Only string values are collected from exports; condition keys ("import",
// "require") pick a value and are not paths.

const SOURCE_TARGET = /^(?:\.\/)?src\//;

/**
 * @param {{ main?: string, module?: string, types?: string, bin?: string | Record<string, string>, exports?: unknown }} pkg
 *   a packed package.json.
 * @returns {string[]} unique entry targets; source type pointers are excluded,
 *   bin targets are kept even under src/.
 */
export function entryTargetsOf(pkg) {
  const entries = [pkg.main, pkg.module, pkg.types];
  collectStrings(pkg.exports, entries);
  // bin is a runtime entry, not a type pointer: keep it even under src/ so the
  // gate does not silently stop checking a declared command.
  const bins = [];
  if (typeof pkg.bin === "string") bins.push(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === "object") Object.values(pkg.bin).forEach((t) => bins.push(t));
  // Empty values are kept so the gate fails loudly instead of skipping them.
  return [...new Set([
    ...entries.filter((t) => typeof t === "string" && !SOURCE_TARGET.test(t)),
    ...bins.filter((t) => typeof t === "string"),
  ])];
}

function collectStrings(node, out) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const value of node) collectStrings(value, out);
  else if (node && typeof node === "object") for (const value of Object.values(node)) collectStrings(value, out);
}

/** A manifest target must be a non-empty path inside the tarball. */
export function isTarballTarget(target) {
  const t = String(target);
  return t.length > 0
    && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(t)
    && !t.split(/[\\/]/).includes("..");
}
