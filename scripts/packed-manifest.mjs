// scripts/packed-manifest.mjs
// Protocols a packed manifest must not carry. pnpm pack rewrites `workspace:`
// and `catalog:` in every dependency field to the installed version; a tarball
// that still carries either one cannot be installed by npm, and the release
// job publishes exactly these tarballs. Step 5 of ship-gate fails on any leak.
//
// Design: every field ending in `ependencies` is read, not just the runtime
// ones — pnpm rewrites all of them, and the publish incident that motivated
// the workspace: check was a peer field, not `dependencies`.

const DEP_FIELD = /[Dd]ependencies$/;

/**
 * @param {Record<string, unknown>} pkg a packed package.json.
 * @returns {string[]} one line per dependency value that still names an
 *   unresolved `workspace:` / `catalog:` protocol; empty when the pack
 *   rewrote everything.
 */
export function protocolLeaks(pkg) {
  const problems = [];
  for (const [field, deps] of Object.entries(pkg ?? {})) {
    if (!DEP_FIELD.test(field) || !deps || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, value] of Object.entries(deps)) {
      const text = String(value);
      if (text.startsWith("workspace:")) {
        problems.push(field + "." + name + " still workspace: (" + text + ") — publish via pnpm pack tarball, not npm publish dir");
      } else if (text.startsWith("catalog:")) {
        problems.push(field + "." + name + " still catalog: (" + text + ") — pnpm pack must replace it with the catalog version");
      }
    }
  }
  return problems;
}
