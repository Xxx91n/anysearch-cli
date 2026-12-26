// scripts/tag-gate-facts.mjs
// Facts for check-version-rules --tag: the repository's `v*` tag refs and the
// GitHub compare status of the tagged commit against main.
//
// Collection goes through `gh api` (the release workflow's GH_TOKEN). The data
// layer is injectable: tests either hand fetchTagFacts a fake runGh or point
// check-version-rules at a facts JSON file (ANS_CHECK_VERSION_RULES_FACTS), so
// no test touches the network, a real gh, or a real tag.
//
// Node stdlib only.

import { spawnSync } from "node:child_process";
import fs from "node:fs";

const MAX_BUFFER = 16 * 1024 * 1024;

/** Default gh api runner: same spawn shape the release scripts use. */
export function runGhApi(args) {
  const res = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: MAX_BUFFER });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    error: res.error,
  };
}

function readApiJson(res, label) {
  if (res.error) return { error: "gh api " + label + " could not run: " + res.error.message };
  if (res.status !== 0) {
    const detail = (res.stderr || "").trim();
    return { error: "gh api " + label + " exited " + res.status + (detail ? ": " + detail : "") };
  }
  try {
    return { value: JSON.parse(res.stdout) };
  } catch (error) {
    return { error: "gh api " + label + " did not return JSON: " + error.message };
  }
}

function flattenTagPages(parsed) {
  if (!Array.isArray(parsed)) return null;
  if (parsed.every((page) => Array.isArray(page))) return parsed.flat();
  if (parsed.every((entry) => entry && typeof entry === "object")) return parsed;
  return null;
}

/**
 * Fetch the two facts check-version-rules --tag needs:
 *   tags    — every `v*` tag ref with its object.type (rule 2 and rule 4)
 *   compare — { status } of compare/<sha>...main (rule 3)
 * Returns { facts } or { error } (exit 2 at the CLI).
 */
export function fetchTagFacts({ repo, sha, runGh = runGhApi }) {
  if (!repo) return { error: "GITHUB_REPOSITORY is empty — cannot tell which repository to ask gh api about" };
  if (!sha) return { error: "GITHUB_SHA is empty — cannot tell which commit the tag names" };

  // Design: one matching-refs call returns every v* tag with its object.type,
  // so rule 2 (previous tag version) and rule 4 (annotated vs lightweight) read
  // the same list. --paginate --slurp flattens every page into one array.
  const tagsRes = readApiJson(
    runGh(["repos/" + repo + "/git/matching-refs/tags/v", "--paginate", "--slurp"]),
    "git/matching-refs/tags/v",
  );
  if (tagsRes.error) return { error: tagsRes.error };
  const tags = flattenTagPages(tagsRes.value);
  if (!tags) return { error: "gh api git/matching-refs/tags/v returned an unexpected shape" };

  // Design: GitHub's compare status describes head relative to base. An
  // ancestor tag must report ahead/identical, which means base=tag sha and
  // head=main (`<sha>...main`); `main...<sha>` would report behind for the
  // very ancestor tags this rule is meant to accept.
  const compareRes = readApiJson(
    // Pull only `status` through gh's jq so a large compare payload never sits in the step's buffer.
    runGh(["repos/" + repo + "/compare/" + sha + "...main", "--jq", "{status: .status}"]),
    "compare/<sha>...main",
  );
  if (compareRes.error) return { error: compareRes.error };
  if (!compareRes.value || typeof compareRes.value !== "object") {
    return { error: "gh api compare/<sha>...main returned an unexpected shape" };
  }

  return { facts: { tags, compare: { status: compareRes.value.status } } };
}

/** Read an injected tag facts file: { tags: [...], compare: { status } }. */
export function readTagFactsFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { error: "cannot read tag facts file (" + file + "): " + error.message };
  }
  let facts;
  try {
    facts = JSON.parse(text);
  } catch (error) {
    return { error: "tag facts file (" + file + ") is not JSON: " + error.message };
  }
  if (!facts || typeof facts !== "object" || !Array.isArray(facts.tags) || !facts.compare || typeof facts.compare !== "object") {
    return { error: "tag facts file (" + file + ") must hold { tags: [...], compare: { status } }" };
  }
  return { facts };
}
