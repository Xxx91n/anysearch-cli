import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkLocalActionRefs,
  classifyLocalUsesRef,
  discoverAllLocalActions,
  discoverWorkflows,
  findLocalActionRefs,
  resolveInstalled,
  resolveYaml,
  structuralCheck,
} from "../check-workflows.mjs";
import { FAMILIES, FAMILY_PATTERN, familyOf } from "../check-runs-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WF_DIR = path.join(ROOT, ".github", "workflows");

function withTempRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-check-workflows-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("structuralCheck skips quotes after blank lines inside `- run: |` and catches broken sibling keys", () => {
  const valid = [
    "name: t",
    "on: push",
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: |",
    "          echo start",
    "",
    "          echo \"it's fine\"",
  ].join("\n");
  assert.deepEqual(structuralCheck(valid).problems, []);

  const brokenSibling = [
    "name: t",
    "on: push",
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: |",
    "          echo ok",
    "        if: \"unclosed",
  ].join("\n");
  assert.ok(
    structuralCheck(brokenSibling).problems.some((p) => p.includes('unbalanced " quote')),
    "broken quote on sibling field after `- run: |` must be caught",
  );
});

test("structuralCheck records top-level block scalar keys such as `description: |`", () => {
  const action = [
    "name: my-action",
    "description: |",
    "  first line",
    "",
    "  second line",
    "runs:",
    "  using: composite",
    "  steps: []",
  ].join("\n");
  const { problems, topKeys } = structuralCheck(action);
  assert.deepEqual(problems, []);
  assert.deepEqual(topKeys, ["name", "description", "runs"]);
});

test("findLocalActionRefs finds sibling uses after `- name: |`, handles quoted spaces, and ignores block scalars", () => {
  const yml = [
    "jobs:",
    "  a:",
    "    steps:",
    "      - name: |",
    "          Setup step",
    "        uses: ./custom-action",
    "      - uses: \"./my actions/setup\" # inline note",
    "      # - uses: ./commented-out",
    "      - run: |",
    "          uses: ./inside-shell",
  ].join("\n");
  assert.deepEqual(
    findLocalActionRefs(yml).map((r) => r.ref),
    ["./custom-action", "./my actions/setup"],
  );
});

test("classifyLocalUsesRef enforces repo bounds, direct workflow files, action directories, and forward slashes", () => {
  withTempRepo((root) => {
    writeFile(root, ".github/workflows/ci.yml", "name: ci\non: push\njobs: {}\n");
    writeFile(root, ".github/workflows/sub/nested.yml", "name: n\non: push\njobs: {}\n");
    writeFile(root, ".github/actions/setup/action.yml", "name: s\ndescription: s\nruns:\n  using: composite\n  steps: []\n");

    const okAction = classifyLocalUsesRef("./.github/actions/setup", root);
    assert.equal(okAction.ok, true);
    assert.equal(okAction.kind, "action");
    assert.equal(okAction.label, "actions/setup/action.yml");

    const okWf = classifyLocalUsesRef("./.github/workflows/ci.yml", root);
    assert.equal(okWf.ok, true);
    assert.equal(okWf.kind, "workflow");

    assert.equal(classifyLocalUsesRef("./../../escape", root).ok, false);
    assert.equal(classifyLocalUsesRef("./.github\\actions\\setup", root).ok, false);
    assert.equal(classifyLocalUsesRef("./.github/workflows/sub/nested.yml", root).ok, false);
    assert.equal(classifyLocalUsesRef("./.github/actions/setup/action.yml", root).ok, false);

    const rootRef = classifyLocalUsesRef("./", root);
    assert.equal(rootRef.ok, false);
    assert.match(rootRef.error, /missing action\.yml/);
  });
});

test("discoverAllLocalActions and checkLocalActionRefs cover nested cycles and AST flow mappings", () => {
  withTempRepo((root) => {
    writeFile(
      root,
      ".github/workflows/w.yml",
      "name: w\non: push\njobs:\n  j:\n    steps:\n      - uses: ./ci/custom\n      - { uses: ./tools/flow }\n",
    );
    writeFile(root, ".github/actions/std/action.yml", "name: s\ndescription: s\nruns:\n  using: composite\n  steps: []\n");
    writeFile(
      root,
      "ci/custom/action.yml",
      "name: c\ndescription: c\nruns:\n  using: composite\n  steps:\n    - uses: ./ci/nested\n",
    );
    writeFile(
      root,
      "ci/nested/action.yaml",
      "name: n\ndescription: n\nruns:\n  using: composite\n  steps:\n    - uses: ./ci/custom\n",
    );
    writeFile(root, "tools/flow/action.yml", "name: f\ndescription: f\nruns:\n  using: composite\n  steps: []\n");

    const mockYaml = {
      parse(text) {
        if (text.includes("./tools/flow")) {
          return { jobs: { j: { steps: [{ uses: "./ci/custom" }, { uses: "./tools/flow" }] } } };
        }
        return { runs: { steps: [] } };
      },
    };
    const found = discoverAllLocalActions(root, mockYaml).map((x) => x.label);
    assert.deepEqual(found, [
      "actions/std/action.yml",
      "ci/custom/action.yml",
      "ci/nested/action.yaml",
      "tools/flow/action.yml",
    ]);

    const astProblems = checkLocalActionRefs(
      "jobs:\n  j:\n    steps:\n      - { uses: ./missing-flow }\n",
      root,
      { jobs: { j: { steps: [{ uses: "./missing-flow" }] } } },
    );
    assert.equal(astProblems.length, 1);
    assert.match(astProblems[0], /\.\/missing-flow/);
  });
});

// Design: a parser that resolves but cannot load its entry is broken, and only a
// resolve miss means "not installed" — the two must not collapse into one answer.
test("resolveInstalled loads a parser from the pnpm store layout", () => {
  withTempRepo((root) => {
    const dir = "node_modules/.pnpm/yaml@1.2.3/node_modules/yaml";
    writeFile(root, dir + "/package.json", JSON.stringify({ name: "yaml", version: "1.2.3", main: "index.js" }));
    writeFile(root, dir + "/index.js", "module.exports = { parsed: true };\n");
    assert.equal(resolveInstalled(root, "yaml").parsed, true);
    assert.equal(resolveYaml(root).parsed, true);
  });
});

test("resolveInstalled throws when the package directory exists but its entry does not resolve", () => {
  withTempRepo((root) => {
    writeFile(root, "node_modules/yaml/package.json", JSON.stringify({ name: "yaml", version: "0.0.0", main: "missing.js" }));
    assert.throws(() => resolveInstalled(root, "yaml"), (err) => err.code === "MODULE_NOT_FOUND");
  });
});

test("resolveInstalled returns null when the package is not installed at all", () => {
  withTempRepo((root) => {
    assert.equal(resolveInstalled(root, "yaml"), null);
    assert.equal(resolveYaml(root), null);
  });
});

function jobDisplayName(jobId, job) {
  return typeof job?.name === "string" && job.name.trim() !== "" ? job.name.trim() : jobId;
}

// Design: lock the release gate against check-name drift without mirroring the
// OS matrix — matrix mirroring proved too brittle and was dropped (#406);
// instead each family must match at least one real workflow job display name
// through the production familyOf predicate, and release.yml's hand-copied
// check-regexp must equal the pattern derived from FAMILIES.
function checkReleaseGateNameLock({ workflows, releaseDoc }) {
  const problems = [];
  const displayNames = [];
  for (const { doc } of workflows) {
    if (!doc?.jobs || typeof doc.jobs !== "object") continue;
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      displayNames.push(jobDisplayName(jobId, job));
    }
  }
  for (const family of FAMILIES) {
    if (!displayNames.some((name) => familyOf(name) === family)) {
      problems.push(`family "${family}" matches no workflow job display name`);
    }
  }
  const steps = Array.isArray(releaseDoc?.jobs?.["release-gate"]?.steps)
    ? releaseDoc.jobs["release-gate"].steps
    : [];
  const regexpSteps = steps.filter((step) => typeof step?.with?.["check-regexp"] === "string");
  if (regexpSteps.length !== 1) {
    problems.push(`release.yml release-gate must define exactly one check-regexp step (found ${regexpSteps.length})`);
  } else {
    const waitStep = regexpSteps[0];
    const actual = waitStep.with["check-regexp"];
    if (actual !== FAMILY_PATTERN) {
      problems.push(`release.yml check-regexp drift: expected ${JSON.stringify(FAMILY_PATTERN)}, got ${JSON.stringify(actual)}`);
    }
    const workflowName = typeof releaseDoc?.name === "string" ? releaseDoc.name.trim() : "";
    const runningName = typeof waitStep.with["running-workflow-name"] === "string"
      ? waitStep.with["running-workflow-name"].trim()
      : "";
    if (!workflowName || runningName !== workflowName) {
      problems.push(
        `release.yml running-workflow-name drift: expected ${JSON.stringify(workflowName)}, got ${JSON.stringify(runningName)}`,
      );
    }
  }
  return problems;
}

test("release gate name lock flags unmatched families and release.yml check-regexp drift", () => {
  const oldWorkflows = [
    {
      file: "ci.yml",
      doc: {
        jobs: {
          "check-build": {},
          "install-smoke": { name: "install-smoke (B2: pack -> clean install -> doctor -> domain -> search)" },
          "test-online": { name: "test:online (online-gated: store vector-arm + embedding, network required)" },
        },
      },
    },
    {
      file: "ship-gate.yml",
      doc: {
        jobs: {
          "ship-gate": { name: "ship-gate (${{ matrix.os }})" },
          "memory-eval": { name: "memory-eval (golden, lane-selected)" },
        },
      },
    },
  ];
  const oldRelease = {
    name: "Release",
    jobs: {
      "release-gate": {
        steps: [
          {
            with: {
              "check-regexp": "^(check-build|install-smoke|test:online|ship-gate|memory-eval)\\b",
              "running-workflow-name": "release",
            },
          },
        ],
      },
    },
  };
  const driftProblems = checkReleaseGateNameLock({
    workflows: oldWorkflows,
    releaseDoc: oldRelease,
  });
  assert.equal(driftProblems.length, FAMILIES.length + 2);
  for (let i = 0; i < FAMILIES.length; i++) {
    assert.ok(driftProblems[i].includes(FAMILIES[i]), `missing family should be named: ${FAMILIES[i]}`);
  }
  assert.match(driftProblems[FAMILIES.length], /check-regexp drift/);
  assert.match(driftProblems[FAMILIES.length + 1], /running-workflow-name drift/);

  const [checkBuild, installSmoke, testOnline, shipGate, memoryEval] = FAMILIES;
  const alignedWorkflows = [
    {
      file: "ci.yml",
      doc: {
        jobs: {
          "check-build": { name: checkBuild },
          "install-smoke": { name: installSmoke },
          "test-online": { name: testOnline },
        },
      },
    },
    {
      file: "ship-gate.yml",
      doc: {
        jobs: {
          "ship-gate": { name: shipGate },
          "memory-eval": { name: memoryEval },
        },
      },
    },
  ];
  const alignedRelease = {
    name: "Release",
    jobs: {
      "release-gate": {
        steps: [{ with: { "check-regexp": FAMILY_PATTERN, "running-workflow-name": "Release" } }],
      },
    },
  };
  assert.deepEqual(
    checkReleaseGateNameLock({
      workflows: alignedWorkflows,
      releaseDoc: alignedRelease,
    }),
    [],
  );
});

test("real workflows satisfy the release gate family and check-regexp lock", () => {
  // Fail-closed: a missing YAML parser must not quietly turn the lock green.
  const YAML = resolveYaml(ROOT);
  assert.ok(YAML, "yaml parser missing; release gate name lock cannot run");

  const files = discoverWorkflows(WF_DIR);
  assert.ok(files.length > 0, "no workflow files found under .github/workflows");
  const workflows = files.map((file) => ({
    file,
    doc: YAML.parse(fs.readFileSync(path.join(WF_DIR, file), "utf8")),
  }));
  const releaseEntry = workflows.find((entry) => entry.file === "release.yml");
  assert.ok(releaseEntry, "release.yml must exist under .github/workflows");

  const ciEntry = workflows.find((entry) => entry.file === "ci.yml");
  assert.ok(ciEntry, "ci.yml must exist under .github/workflows");
  const anysearchJob = ciEntry.doc?.jobs?.["test-online-anysearch"];
  assert.ok(anysearchJob, "ci.yml must keep test-online-anysearch");
  const anysearchName = jobDisplayName("test-online-anysearch", anysearchJob);
  assert.equal(
    familyOf(anysearchName),
    null,
    `test-online-anysearch ("${anysearchName}") must stay outside FAMILIES so an external endpoint blip cannot fail a release`,
  );

  const problems = checkReleaseGateNameLock({
    workflows,
    releaseDoc: releaseEntry.doc,
  });
  assert.deepEqual(problems, []);
});
