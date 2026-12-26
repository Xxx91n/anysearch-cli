// scripts/release-tag.mjs
// Version rules for a release: the strict SemVer judge shared by sync-version and
// check-version-rules, plus the release tag's version compared with the root
// package.json version.
//
// A release is published from a tag: .github/workflows/release.yml publishes only on a
// `v*` tag push, and the root package.json version is the only version source. Nothing
// else in the repo reads a tag, so this file is where "the tag names the version we are
// shipping" lives.
//
// Node stdlib only. No CLI: release-gate, sync-version and check-version-rules import
// these functions directly.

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
  if (typeof manifest?.version !== "string" || manifest.version.length === 0) {
    return { error: "the root package.json (" + file + ") has no version" };
  }
  return { version: manifest.version };
}

// Design: strict SemVer 2.0.0 grammar is handwritten with Node stdlib — no `semver`
// dependency; core numbers and numeric pre-release identifiers reject leading zeros,
// build identifiers allow them, and empty dot-separated parts or characters outside
// ASCII alphanumerics + hyphen are rejected.
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** True only for a strict SemVer 2.0.0 version (no `v` prefix, no padding, no empty parts). */
export function isStrictSemVer(value) {
  return typeof value === "string" && STRICT_SEMVER.test(value);
}

/**
 * null when the tag names the root version, otherwise one line naming the tag, the tag's
 * version and the root version, plus the two ways out that actually fit the direction of
 * the mismatch.
 *
 * Plain string equality against "v" + rootVersion: no semver parsing, so the numbers get
 * one rule and the version value keeps one copy.
 */
export function tagVersionProblem({ refName, rootVersion }) {
  const tag = typeof refName === "string" ? refName : "";
  const expected = "v" + rootVersion;
  // A tag with no v prefix names no version at all; it cannot match even when the digits do.
  const tagVersion = tag.startsWith("v") ? tag.slice(1) : "";

  if (tagVersion && tagVersion === rootVersion) return null;

  if (!tagVersion) {
    return (
      "tag " + (tag || "<empty>") + " names no version — the root package.json says " + rootVersion +
      "; push " + expected + " (only a v<version> tag starts the release workflow)"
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
