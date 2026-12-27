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
// Node stdlib only. No CLI: release-gate, sync-version and check-version-rules
// import these functions directly.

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

// Design: strict SemVer 2.0.0 is handwritten with Node stdlib — no `semver` dependency; leading zeros rejected in core/pre-release numbers (build numbers allow them), empty or illegal parts rejected.
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** True only for a strict SemVer 2.0.0 version (no `v` prefix, no padding, no empty parts). */
export function isStrictSemVer(value) {
  return typeof value === "string" && STRICT_SEMVER.test(value);
}

function compareNumericStrings(left, right) {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Parse a strict SemVer into its precedence parts, or null when it is not strict SemVer. */
function parseSemVer(value) {
  if (!isStrictSemVer(value)) return null;
  const withoutBuild = value.split("+")[0];
  const dash = withoutBuild.indexOf("-");
  const core = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
  const prerelease = dash >= 0 ? withoutBuild.slice(dash + 1).split(".") : [];
  const [major, minor, patch] = core.split(".");
  return { major, minor, patch, prerelease };
}

/**
 * SemVer 2.0.0 precedence: -1 when left < right, 0 when equal (build metadata
 * ignored), 1 when left > right; null when either side is not strict SemVer.
 * Numeric identifiers compare as digit strings, never as JS numbers, so huge
 * components do not lose precision.
 */
export function compareSemVer(left, right) {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  if (!a || !b) return null;
  for (const part of ["major", "minor", "patch"]) {
    const order = compareNumericStrings(a[part], b[part]);
    if (order !== 0) return order;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < shared; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return compareNumericStrings(x, y);
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

/** Tag name without the `refs/tags/` prefix, or "" for a non-string. */
export function tagNameOf(value) {
  if (typeof value !== "string") return "";
  return value.startsWith("refs/tags/") ? value.slice("refs/tags/".length) : value;
}

/**
 * Highest strict SemVer among the `v*` tag refs, skipping the current tag so
 * rerunning the same tag still compares against the tag before it.
 *
 * Returns { version } (null when there is no other v* tag) or { error } when
 * the list is malformed or holds a `v*` tag that is not `v<strict SemVer>` —
 * ordering is undefined then, so the gate refuses to guess which version came
 * before.
 *
 * @param {Array<{ref: string}|string>} refs GitHub refs (`refs/tags/v1.2.3`)
 * @param {string} currentTag the tag this run is for (`v1.2.3` or full ref)
 */
export function highestPreviousTagVersion(refs, currentTag = "") {
  if (!Array.isArray(refs)) return { error: "the tag ref list is not an array" };
  const current = tagNameOf(currentTag);
  let highest = null;
  for (const entry of refs) {
    const rawRef = typeof entry === "string" ? entry : entry?.ref;
    if (typeof rawRef !== "string" || rawRef.length === 0) {
      return { error: "a tag ref in the list has no ref name" };
    }
    const name = tagNameOf(rawRef);
    if (!name.startsWith("v")) continue;
    if (current && name === current) continue;
    const version = name.slice(1);
    // Design: fail closed on a v* tag that is not strict SemVer — the list order is undefined, so guessing the previous version could let a lower release through.
    if (!isStrictSemVer(version)) {
      return { error: "tag " + name + " is not v<strict SemVer> — cannot tell which tag version came before " + (current || "this tag") };
    }
    if (highest === null || compareSemVer(version, highest) > 0) highest = version;
  }
  return { version: highest };
}

/**
 * Rule result shape for the tag-time checks: null passes, { violation } is a
 * rule red (exit 1), { error } is could-not-determine (exit 2).
 */

/** Rule 2: the root version must be strictly greater than every other v* tag version. */
export function previousTagVersionRule({ rootVersion, refs, currentTag }) {
  if (!isStrictSemVer(rootVersion)) {
    return { error: "root version " + JSON.stringify(rootVersion) + " is not strict SemVer; cannot compare tag versions" };
  }
  const highest = highestPreviousTagVersion(refs, currentTag);
  if (highest.error) return { error: highest.error };
  if (highest.version === null) return null;
  if (compareSemVer(rootVersion, highest.version) > 0) return null;
  return {
    violation:
      "root version " + rootVersion + " is not greater than the previous v* tag version " +
      highest.version + " (v" + highest.version + ")",
  };
}

/**
 * Rule 3: the tagged commit must be an ancestor of main. The compare facts
 * come from GitHub's `compare/<sha>...main`, where status `ahead` or
 * `identical` means main contains the tag commit; `behind` or `diverged`
 * means the tag has commits main does not.
 */
export function tagAncestorRule({ status, currentTag }) {
  if (status === "ahead" || status === "identical") return null;
  const name = tagNameOf(currentTag) || "<current tag>";
  if (status === "behind" || status === "diverged") {
    return { violation: "tag " + name + " commit is not an ancestor of main (compare status " + status + ")" };
  }
  return {
    error: "compare status for tag " + name + " is " + JSON.stringify(status) + "; cannot tell whether the tag commit is on main",
  };
}

/** Rule 4: the tag must be annotated (`object.type` tag), not lightweight (`commit`). */
export function tagTypeRule({ refs, currentTag }) {
  const name = tagNameOf(currentTag);
  if (!name) return { error: "no tag name given; cannot check whether the tag is annotated" };
  if (!Array.isArray(refs)) return { error: "the tag ref list is not an array" };
  const entry = refs.find((candidate) => tagNameOf(typeof candidate === "string" ? candidate : candidate?.ref) === name);
  if (!entry) return { error: "the repository tag list has no ref for " + name };
  const type = typeof entry === "object" ? entry.object?.type : undefined;
  if (type === "tag") return null;
  if (type === "commit") {
    return {
      violation: "tag " + name + " is a lightweight tag (object.type commit); release tags must be annotated (git tag -a)",
    };
  }
  return {
    error: "tag " + name + " has object.type " + JSON.stringify(type) + "; cannot tell whether it is annotated",
  };
}

/**
 * null when the tag names the root version, otherwise one line naming the tag, the tag's
 * version and the root version, plus the two fixes for its direction that do not need
 * moving the tag.
 *
 * String equality decides the match against "v" + rootVersion so the numbers get one rule
 * and the version value keeps one copy; the direction of the wording uses the shared
 * SemVer precedence when both sides are strict SemVer.
 */
// Design: tags are immutable once created (the v* tag immutability ruleset blocks
// update, deletion, and force-push) — never suggest moving a tag. When the tag is
// ahead of the root version, set the root version to the tag's version or bump
// patch from the tag's version; when the root version is ahead, keep it and push
// the root version's new tag.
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

  const prefix =
    "tag " + tag + " (tag version " + tagVersion + ") != root package.json version " + rootVersion +
    " — refusing to publish a divergent release; the tag is already created and immutable, so it cannot be moved: ";
  const lockstepNote = " (check-version-lockstep keeps the workspace copies on it)";

  // Design: compare with strict SemVer — only a strict order picks the
  // directional wording (an ahead root keeps its number; an ahead tag aligns or
  // bumps); ties and non-strict values stay neutral.
  const direction = compareSemVer(tagVersion, rootVersion);
  if (direction < 0) {
    return (
      prefix + "keep the root version and push a new tag " + expected +
      " (or bump patch from " + rootVersion + " and push that new tag)"
    );
  }
  if (direction > 0) {
    return (
      prefix + "set the root version to " + tagVersion + lockstepNote +
      ", or bump patch from " + tagVersion + " and push a new tag"
    );
  }
  if (!isStrictSemVer(tagVersion) || !isStrictSemVer(rootVersion)) {
    return (
      prefix + "the two versions are not both strict SemVer, so no direction applies: " +
      "fix the root version and tag to the same strict SemVer version, then bump patch and push a new tag if needed"
    );
  }

  return (
    prefix + "the two versions are equal by SemVer precedence, so no direction applies: " +
    "make the root version exactly " + tagVersion + lockstepNote +
    ", or bump patch from " + tagVersion + " and push a new tag"
  );
}
