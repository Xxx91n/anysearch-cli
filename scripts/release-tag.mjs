// scripts/release-tag.mjs
// The one place the release tag's version is compared with the root package.json version.
//
// A release is published from a tag: .github/workflows/release.yml publishes only on a
// `v*` tag push, and the root package.json version is the only version source. Nothing
// else in the repo reads a tag, so this file is where "the tag names the version we are
// shipping" lives.
//
// Node stdlib only. No CLI: scripts/release-gate.mjs --post-tag calls the functions, and
// scripts/test/release-tag.test.mjs imports them directly.

import fs from "node:fs";
import path from "node:path";

/** The root manifest's version exactly as written, or the reason it cannot be read. */
export function readRootVersion(root) {
  const file = path.join(root, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { error: "cannot read the root package.json (" + file + "): " + error.message };
  }
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    return { error: "the root package.json (" + file + ") has no version" };
  }
  return { version: manifest.version };
}

function quoted(value) {
  return value ? value : "<empty>";
}

/**
 * null when the tag names the root version, otherwise one line naming the tag, the tag's
 * version and the root version, plus the two ways out that actually fit the direction of
 * the mismatch.
 *
 * Plain string equality against "v" + rootVersion. No semver parsing: a version grammar
 * here would be a second rule for the same numbers, and #767/#797 were about not keeping a
 * second copy of the version value.
 */
export function tagVersionProblem({ refName, rootVersion }) {
  const tag = typeof refName === "string" ? refName : "";
  const expected = "v" + rootVersion;
  // A tag with no v prefix names no version at all; it cannot match even when the digits do.
  const tagVersion = tag.startsWith("v") ? tag.slice(1) : null;

  if (tagVersion && tagVersion === rootVersion) return null;

  if (tagVersion === null) {
    return (
      "tag " + quoted(tag) + " names no version (it does not start with v) — the root package.json says " +
      rootVersion + "; push " + expected + " for that version, or v<the version you meant> once the root version says it"
    );
  }

  if (!tagVersion) {
    return (
      "tag v names no version — the root package.json says " + rootVersion +
      "; push " + expected + ", or retag with the version you meant"
    );
  }

  return (
    "tag " + tag + " (tag version " + tagVersion + ") != root package.json version " + rootVersion +
    " — refusing to publish a divergent release; if " + tagVersion +
    " is the version you meant to ship, set the root version to " + tagVersion +
    " (check-version-lockstep keeps the workspace copies on it) and re-tag; if " + rootVersion +
    " is right, move the tag onto that commit as " + expected
  );
}
