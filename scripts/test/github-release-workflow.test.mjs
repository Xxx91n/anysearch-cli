// release.yml 中 github-release job 的静态断言：形状、权限、changelog-section 解析与已存在跳过。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveYaml } from "../check-workflows.mjs";
import { FAMILIES, familyOf } from "../check-runs-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RELEASE = path.join(ROOT, ".github", "workflows", "release.yml");
const text = fs.readFileSync(RELEASE, "utf8");

let cachedDoc;
function releaseDoc() {
  if (!cachedDoc) {
    const YAML = resolveYaml(ROOT);
    assert.ok(YAML, "yaml parser missing; GitHub release workflow assertions cannot run");
    cachedDoc = YAML.parse(text);
  }
  return cachedDoc;
}

function usesOf(job) {
  return (job?.steps ?? []).map((step) => step.uses).filter((ref) => typeof ref === "string");
}

test("release.yml defines github-release after publish with job-level contents: write", () => {
  const doc = releaseDoc();
  const job = doc.jobs["github-release"];
  assert.ok(job, "release.yml must define github-release");
  assert.equal(job.needs, "publish");
  assert.ok(job["timeout-minutes"] > 0, "github-release must bound its runtime");
  assert.deepEqual(job.permissions, { contents: "write" });

  const publish = doc.jobs.publish;
  assert.equal(publish?.needs, "release-gate");
  assert.deepEqual(publish?.permissions, { "id-token": "write", contents: "read" });
  const publishRun = (publish?.steps ?? []).map((step) => step.run ?? "").join("\n");
  for (const glob of [
    ".release/pack/anysearch-cli-embedding-*.tgz",
    ".release/pack/anysearch-cli-cli-*.tgz",
    ".release/pack/anysearch-cli-dsh-plugin-*.tgz",
  ]) {
    assert.ok(publishRun.includes(glob), `publish must ship ${glob} before github-release can run`);
  }
});

test("github-release display name stays outside the five gated check families", () => {
  const job = releaseDoc().jobs["github-release"];
  const name = typeof job?.name === "string" ? job.name.trim() : "";
  assert.ok(name, "github-release needs a display name");
  assert.equal(familyOf(name), null, `"${name}" must not start with any of: ${FAMILIES.join(", ")}`);
});

test("github-release uses only the pinned checkout and local setup action", () => {
  const doc = releaseDoc();
  const uses = usesOf(doc.jobs["github-release"]);
  assert.ok(uses.includes("./.github/actions/setup"), "github-release must use the local setup action");
  for (const ref of uses) {
    assert.ok(
      /^actions\/checkout@[0-9a-f]{40}$/.test(ref) || ref === "./.github/actions/setup",
      `third-party or unpinned action: ${ref}`,
    );
  }
  const checkout = uses.find((ref) => ref.startsWith("actions/checkout@"));
  const publishCheckout = usesOf(doc.jobs.publish).find((ref) => ref.startsWith("actions/checkout@"));
  assert.equal(checkout, publishCheckout, "github-release must reuse publish's pinned checkout SHA");
});

test("release creation uses the shared parser fail-closed and skips an existing Release", () => {
  const job = releaseDoc().jobs["github-release"];
  const step = (job?.steps ?? []).find(
    (candidate) => typeof candidate.run === "string" && candidate.run.includes("gh release create"),
  );
  assert.ok(step, "a step must run gh release create");
  assert.equal(step.env?.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
  assert.equal(job.env?.GH_TOKEN, undefined, "GH_TOKEN must be step-level, not job-level");

  const script = step.run;
  assert.ok(script.includes("set -euo pipefail"), "errors must abort the step");
  assert.ok(script.includes('TAG="${GITHUB_REF_NAME}"'), "the Release tag is the pushed tag");
  assert.ok(script.includes("v[0-9]*)"), "the script refuses a ref that is not a version tag");
  assert.ok(script.includes('NOTES="$RUNNER_TEMP/'), "notes file is temporary, not a committed release-notes file");

  const notesCall = script.indexOf('node scripts/changelog-section.mjs "$VERSION" --notes-file "$NOTES"');
  const titleCall = script.indexOf('node scripts/changelog-section.mjs "$VERSION" --title');
  const viewCall = script.indexOf('gh release view "$TAG"');
  const createCall = script.indexOf('gh release create "$TAG"');
  assert.ok(notesCall >= 0, "shared parser must write the notes file");
  assert.ok(titleCall >= 0, "shared parser must supply the title");
  assert.ok(viewCall > notesCall && viewCall > titleCall, "existence check runs after the parser");
  assert.ok(createCall > viewCall, "create runs only after the existence check");
  assert.ok(
    script.includes('gh release create "$TAG" --verify-tag --title "$TITLE" --notes-file "$NOTES"'),
    "create must verify the tag and use the generated title and notes file",
  );
  assert.match(script, /::notice::/, "an existing Release must announce the skip");
  assert.match(
    script,
    /view_status[^\n]*-eq 0[^\n]*\n\s+echo "::notice::[^\n]*\n\s+exit 0/,
    "an existing Release must stop before create",
  );
  assert.ok(
    script.includes("grep -qiE 'release not found|could not resolve|http 404'"),
    "only 404 / not found means missing",
  );
  assert.ok(script.includes("already exists") && script.includes("already_exists"), "a create race is also a skip");
  assert.match(
    script,
    /already exists\\?\|already_exists'[^\n]*\n[\s\S]{0,200}?exit 0/,
    "a create race must stop with success",
  );
  assert.ok((script.match(/exit 1/g) ?? []).length >= 2, "unexpected view/create errors fail the step");
  assert.equal(script.includes("|| true"), false, "no error swallowing with || true");
  assert.equal(script.includes("gh release edit"), false, "an existing Release is never overwritten");
  assert.equal(script.includes("--generate-notes"), false, "notes come from CHANGELOG, not generated");
  assert.equal(script.includes("gh issue create"), false, "github-release must not auto-open alert issues");
});

test("release workflow keeps its single tag-push shape", () => {
  const doc = releaseDoc();
  assert.deepEqual(doc.on?.push?.tags, ["v*"], "release.yml stays tag-push only on v*");
  assert.equal(doc.on?.workflow_dispatch, undefined, "no workflow_dispatch in the release workflow");
  assert.doesNotMatch(text, /git push[^\n]*\bmain\b/, "release.yml never pushes to main");
});
