// scripts/entry-targets.mjs
// Entry files a packed manifest declares, as paths inside the tarball.
//
// Design: assert every non-source target, not a dist/lib whitelist — a future
// build dir must not silently fall out of the gate.
//
// Source targets (./src/...) are excluded: they are dev-time type pointers.
// apps/plugin lists only src/capabilities.ts under `files`, so src/index.ts is
// deliberately absent from its tarball; kernel/store/retriever ship their source
// as-is and point `exports` there. Everything else — dist, lib, a root-level
// asset, a future build dir — is part of the shipped contract and is checked.

const SOURCE_TARGET = /^(?:\.\/)?src\//;

/**
 * @param {{ main?: string, module?: string, types?: string, exports?: unknown }} pkg
 *   a packed package.json.
 * @returns {string[]} unique non-source entry targets.
 */
export function entryTargetsOf(pkg) {
  const targets = [pkg.main, pkg.module, pkg.types];
  const collect = (node) => {
    if (typeof node === "string") targets.push(node);
    else if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === "object") Object.values(node).forEach(collect);
  };
  collect(pkg.exports);
  return [...new Set(targets.filter((t) => typeof t === "string" && t && !SOURCE_TARGET.test(t)))];
}
