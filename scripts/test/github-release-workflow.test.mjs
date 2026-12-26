// Static assertions on .github/workflows/release.yml for the github-release
// job (#1104): shape, permissions, fail-closed parser use, idempotent skip, and
// the release workflow's locked triggers/checks. Text-level on purpose: the
// workflow YAML structure itself is validated by check-workflows.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FAMILIES, FAMILY_PATTERN, familyOf } from "../check-runs-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RELEASE = path.join(ROOT, ".github", "workflows", "release.yml");
const text = fs.readFileSync(RELEASE, "utf8");

// Top-level job block: from `  <id>:` up to the next indent-2 job key.
function jobBlock(id) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${id}:`);
  assert.notEqual(start, -1, `release.yml must define job ${id}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

// One step block (`      - ...` at indent 6) inside a job.
function stepBlocks(job) {
  const lines = job.split("\n");
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^      - /.test(lines[i])) starts.push(i);
  }
  return starts.map((start, i) =>
    lines.slice(start, i + 1 < starts.length ? starts[i + 1] : lines.length).join("\n"),
  );
}

function stepContaining(job, needle) {
  return stepBlocks(job).find((block) => block.includes(needle)) ?? null;
}

function permissionsOf(job) {
  const lines = job.split("\n");
  const start = lines.findIndex((line) => line === "    permissions:");
  if (start < 0) return null;
  const perms = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = lines[i].match(/^      ([A-Za-z0-9_-]+):\s*([^\s#]+)/);
    if (!match) break;
    perms[match[1]] = match[2];
  }
  return perms;
}

function checkoutRef(job) {
  const match = job.match(/uses:\s*(actions\/checkout@[0-9a-f]{40})\b(?:\s+#.*)?$/m);
  return match?.[1] ?? null;
}

function jobName(job) {
  const match = job.match(/^    name:\s*(.+?)\s*$/m);
  return match ? match[1].replace(/^['"]|['"]$/g, "") : null;
}

test("release.yml defines github-release after publish with job-level contents: write", () => {
  const job = jobBlock("github-release");
  assert.match(job, /^    needs: publish$/m, "github-release must run only after publish");
  assert.deepEqual(permissionsOf(job), { contents: "write" });
  assert.equal(job.includes("id-token"), false, "github-release must not hold id-token");

  const publish = jobBlock("publish");
  assert.match(publish, /^    needs: release-gate$/m);
  assert.deepEqual(permissionsOf(publish), { "id-token": "write", contents: "read" });
  for (const glob of [
    ".release/pack/anysearch-cli-embedding-*.tgz",
    ".release/pack/anysearch-cli-cli-*.tgz",
    ".release/pack/anysearch-cli-dsh-plugin-*.tgz",
  ]) {
    assert.ok(publish.includes(glob), `publish must still ship ${glob} before github-release can run`);
  }
});

test("github-release display name stays outside the five gated check families", () => {
  const name = jobName(jobBlock("github-release"));
  assert.ok(name, "github-release needs a display name");
  assert.equal(familyOf(name), null, `"${name}" must not start with any of: ${FAMILIES.join(", ")}`);
});

test("github-release uses only the pinned checkout and local setup action", () => {
  const job = jobBlock("github-release");
  const uses = [...job.matchAll(/^\s+(?:- )?uses:\s*(\S+)(?:\s+#.*)?\s*$/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2, "expected checkout and setup steps");
  for (const ref of uses) {
    assert.ok(
      /^actions\/checkout@[0-9a-f]{40}$/.test(ref) || ref === "./.github/actions/setup",
      `third-party or unpinned action: ${ref}`,
    );
  }
  assert.ok(uses.includes("./.github/actions/setup"), "github-release must use the local setup action");
  assert.equal(
    checkoutRef(job),
    checkoutRef(jobBlock("publish")),
    "github-release must reuse the same pinned checkout SHA as publish",
  );
});

test("release creation uses the shared parser fail-closed and skips an existing Release", () => {
  const job = jobBlock("github-release");
  const step = stepContaining(job, "gh release create");
  assert.ok(step, "a step must run gh release create");
  assert.match(step, /^        env:\n          GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
  assert.equal(/^    env:/m.test(job), false, "GH_TOKEN must be step-level, not job-level");

  const script = step.slice(step.indexOf("run: |"));
  assert.ok(script.includes("set -euo pipefail"), "errors must abort the step");

  const notesCall = script.indexOf('node scripts/changelog-section.mjs "$VERSION" --notes-file "$NOTES"');
  const titleCall = script.indexOf('node scripts/changelog-section.mjs "$VERSION" --title');
  const viewCall = script.indexOf('gh release view "$TAG"');
  const createCall = script.indexOf('gh release create "$TAG"');
  assert.ok(script.includes("package.json"), "root version comes from package.json");
  assert.ok(notesCall >= 0, "shared parser must write the notes file (--notes-file)");
  assert.ok(titleCall >= 0, "shared parser must supply the title (--title)");
  assert.ok(viewCall > notesCall && viewCall > titleCall, "existence check runs after the parser");
  assert.ok(createCall > viewCall, "create runs only after the existence check");
  assert.ok(script.includes('NOTES="$RUNNER_TEMP/'), "notes file is temporary, not a committed release-notes file");
  assert.ok(
    script.includes('gh release create "$TAG" --verify-tag --title "$TITLE" --notes-file "$NOTES"'),
    "create must verify the tag and use the generated title and notes file",
  );
  assert.ok(script.includes("::notice::"), "an existing Release must announce the skip");
  assert.match(
    script,
    /if \[ "\$view_status" -eq 0 \]; then\n\s+echo "::notice::[^\n]*\n\s+exit 0\n\s+fi/,
    "an existing Release must stop before create",
  );
  assert.ok(script.includes("not found") && script.includes("404"), "only 404 / not found means missing");
  assert.ok(script.includes("already exists") && script.includes("already_exists"), "a create race is also a skip");
  assert.match(
    script,
    /already exists\|already_exists'; then\n\s+echo "::notice::[^\n]*\n\s+exit 0\n\s+fi/,
    "a create race must stop with success",
  );
  assert.match(script, /echo "::error::gh release view failed[^\n]*\n\s+exit 1/);
  assert.match(script, /echo "::error::gh release create failed[^\n]*\n\s+exit 1/);

  assert.equal(script.includes("|| true"), false, "no error swallowing with || true");
  assert.equal(script.includes("gh release edit"), false, "an existing Release is never overwritten");
  assert.equal(script.includes("--generate-notes"), false, "notes come from CHANGELOG, not generated");
  assert.equal(job.includes("gh issue create"), false, "github-release must not auto-open alert issues");
});

test("release workflow keeps its single tag-push shape and locked gate checks", () => {
  assert.match(text, /^on:\n  push:\n    tags: \["v\*"\]$/m, "release.yml stays tag-push only on v*");
  assert.equal(text.includes("workflow_dispatch"), false, "no workflow_dispatch in the release workflow");
  assert.doesNotMatch(text, /git push[^\n]*\bmain\b/, "release.yml never pushes to main");

  const regexp = text.match(/^\s+check-regexp:\s*'(.*)'\s*$/m);
  assert.ok(regexp, "release-gate must keep its check-regexp");
  assert.equal(regexp[1], FAMILY_PATTERN, "check-regexp must stay derived from FAMILIES");
  const running = text.match(/^\s+running-workflow-name:\s*(.+?)\s*$/m);
  assert.ok(running, "release-gate must keep running-workflow-name");
  assert.equal(running[1], "Release");
});
