// scripts/entry-targets.mjs
// Entry files a packed manifest declares: main/module/types, bin, and every
// string value under exports. The step-5 gate asserts each exists, so a pack
// that skipped the workspace build cannot ship an entry that is not there.
//
// Design: skip source type pointers (./src/...) in main/module/types/exports —
// a package's `files` may exclude them on purpose (apps/plugin's src/index.ts).
// `bin` is a runtime entry, so it is always checked. No dist/lib whitelist: a
// future build dir must not silently fall out of the gate.

const SOURCE_TARGET = /^(?:\.\/)?src\//;

/**
 * @typedef {{ field: string, target: string }} EntryTarget
 */

/**
 * @param {{ main?: string, module?: string, types?: string, bin?: string | Record<string, string>, exports?: unknown }} pkg
 *   a packed package.json.
 * @returns {EntryTarget[]} unique entry targets, tagged with the field that
 *   declared them; source type pointers are excluded, bin is always kept.
 */
export function entryTargetsOf(pkg) {
  /** @type {EntryTarget[]} */
  const entries = [];
  for (const field of ["main", "module", "types"]) {
    if (typeof pkg[field] === "string" && !SOURCE_TARGET.test(pkg[field])) entries.push({ field, target: pkg[field] });
  }
  const exported = [];
  collectStrings(pkg.exports, exported);
  for (const target of exported) if (!SOURCE_TARGET.test(target)) entries.push({ field: "exports", target });
  for (const target of binTargets(pkg.bin)) entries.push({ field: "bin", target });

  const seen = new Set();
  return entries.filter(({ field, target }) => {
    const key = field + "\0" + target;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectStrings(node, out) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const value of node) collectStrings(value, out);
  else if (node && typeof node === "object") for (const value of Object.values(node)) collectStrings(value, out);
}

function binTargets(bin) {
  if (typeof bin === "string") return [bin];
  if (bin && typeof bin === "object") return Object.values(bin).filter((t) => typeof t === "string");
  return [];
}

/**
 * @param {unknown} target
 * @returns {string} "" when the target is safe to join under the tarball root,
 *   otherwise what is wrong with it.
 */
export function targetProblem(target) {
  const t = String(target);
  if (t === "") return "target is empty";
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(t)) return "target is absolute";
  if (t.split(/[\\/]/).includes("..")) return "target escapes the tarball";
  return "";
}
