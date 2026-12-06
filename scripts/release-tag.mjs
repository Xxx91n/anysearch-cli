#!/usr/bin/env node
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

/** The root manifest's version, or the reason it cannot be read. */
export function readRootVersion(root) {
  const file = path.join(root, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { error: "cannot read the root package.json (" + file + "): " + error.message };
  }
  const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
  if (!version) return { error: "the root package.json (" + file + ") has no version" };
  return { version };
}

/**
 * null when the tag names the root version (or when this run is not a tag push, in which
 * case nothing is compared); otherwise one line naming the tag, the tag's version and the
 * root version, plus both fixes.
 *
 * The comparison is plain string equality against "v" + rootVersion. No semver parsing:
 * a second version grammar is exactly what #767/#797 removed.
 */
export function tagVersionProblem({ refType, refName, rootVersion }) {
  if (refType !== "tag") return null;
  const tag = typeof refName === "string" ? refName.trim() : "";
  const tagVersion = tag.startsWith("v") ? tag.slice(1) : "";
  if (tagVersion && tagVersion === rootVersion) return null;
  const shown = tag || "<empty>";
  const shownVersion = tagVersion || "none — no v prefix";
  return (
    "tag " + shown + " (tag version " + shownVersion + ") != root package.json version " + rootVersion +
    " — refusing to publish a divergent release; tag v" + rootVersion +
    " instead (bump the root version first), or move the tag onto the commit whose version is " +
    (tagVersion || rootVersion)
  );
}
