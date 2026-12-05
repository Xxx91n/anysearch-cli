// scripts/check-pi-version.mjs: what the exit codes mean (0 clean / 1 drift /
// 2 the check could not run or had nothing to check), which declarations it
// reads, and each drift the gate has to catch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../check-pi-version.mjs", import.meta.url));

const AGENT = "@earendil-works/pi-agent-core";
const AI = "@earendil-works/pi-ai";
const CODING = "@earendil-works/pi-coding-agent";
const TELEMETRY = "@earendil-works/pi-telemetry";
const VERSION = "1.8.0";

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

function check(root) {
  const result = spawnSync(process.execPath, [CLI], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_PI_VERSION_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

function manifest(name, deps) {
  return { name, version: "0.0.0", dependencies: deps };
}

const DEFAULT_MANIFESTS = {
  "apps/cli/package.json": manifest("@x/cli", { [AGENT]: "catalog:", [AI]: "catalog:", [CODING]: "catalog:" }),
  "apps/mcp/package.json": manifest("@x/mcp", { [AGENT]: "catalog:", [AI]: "catalog:", [CODING]: "catalog:" }),
  "packages/kernel/package.json": manifest("@x/kernel", { [AGENT]: "catalog:", [AI]: "catalog:", [CODING]: "catalog:" }),
  "packages/store/package.json": {
    name: "@x/store",
    version: "0.0.0",
    devDependencies: { [TELEMETRY]: "catalog:" },
  },
};

const DEFAULT_CATALOG = (version = VERSION) => [[AGENT, version], [AI, version], [CODING, version], [TELEMETRY, version]];
const DEFAULT_OVERRIDES = [[AGENT, "'catalog:'"], [AI, "'catalog:'"], [CODING, "'catalog:'"], [TELEMETRY, "'catalog:'"]];

function yamlBlock(key, entries) {
  return [key + ":", ...entries.map(([name, value]) => "  '" + name + "': " + value), ""].join("\n");
}

function lockfile(version) {
  const importer = (name, field) => [
    "  " + name + ":",
    "    " + field + ":",
    ...[AGENT, AI, CODING].flatMap((pkg) => [
      "      '" + pkg + "':",
      "        specifier: " + version,
      "        version: " + version + "(peer@1.0.0)",
    ]),
    "",
  ];
  return [
    "lockfileVersion: '9.0'",
    "",
    "overrides:",
    "",
    ...DEFAULT_CATALOG(version).map(([name]) => "  '" + name + "': " + version),
    "",
    "importers:",
    "",
    ...importer("apps/cli", "dependencies"),
    ...importer("apps/mcp", "dependencies"),
    ...importer("packages/kernel", "dependencies"),
    "  packages/store:",
    "    devDependencies:",
    "      '" + TELEMETRY + "':",
    "        specifier: " + version,
    "        version: " + version,
    "",
    "packages:",
    "",
    ...DEFAULT_CATALOG(version).map(([name]) => [
      "  '" + name + "@" + version + "':",
      "    resolution: {integrity: sha512-x}",
    ].join("\n")),
    "",
    "snapshots:",
    "",
    "  '" + AGENT + "@" + version + "(peer@1.0.0)':",
    "    dependencies:",
    "      '" + AI + "': " + version,
    "  '" + AI + "@" + version + "(peer@1.0.0)':",
    "    dependencies:",
    "      '" + TELEMETRY + "': " + version,
    "  '" + CODING + "@" + version + "(peer@1.0.0)':",
    "    dependencies:",
    "      '" + AGENT + "': " + version,
    "",
  ].join("\n");
}

/** A clean checkout: catalog, overrides, four manifests, a converged lockfile. */
function fixture(t, { version = VERSION, catalog = DEFAULT_CATALOG(version), overrides = DEFAULT_OVERRIDES, workspaceYaml, editManifest, editLockfile, raw = {} } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-pi-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "pnpm-workspace.yaml", workspaceYaml ?? [
    "packages:",
    '  - "apps/*"',
    '  - "packages/*"',
    "",
    yamlBlock("overrides", overrides),
    yamlBlock("catalog", catalog),
  ].join("\n"));
  for (const [rel, value] of Object.entries(DEFAULT_MANIFESTS)) {
    const pkg = structuredClone(value);
    editManifest?.(rel, pkg);
    json(root, rel, pkg);
  }
  for (const [rel, content] of Object.entries(raw)) write(root, rel, content);
  const text = lockfile(version);
  write(root, "pnpm-lock.yaml", editLockfile ? editLockfile(text) : text);
  return root;
}

test("a clean checkout passes and reports what it covered", (t) => {
  const run = check(fixture(t));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /4 workspace manifests, 10 PI declarations \(10 pinned\), 4 catalog entries, 4 overrides, \d+ lockfile references, 0 violations/);
});

test("a literal version in a manifest is drift and names the field", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel === "apps/cli/package.json") pkg.dependencies[AI] = VERSION;
    },
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: dependencies\.@earendil-works\/pi-ai is "1\.8\.0" — must be "catalog:"/);
});

test("an override that is not catalog: is drift", (t) => {
  const run = check(fixture(t, {
    overrides: DEFAULT_OVERRIDES.map(([name, value]) => [name, name === AI ? VERSION : value]),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-workspace\.yaml: overrides\.@earendil-works\/pi-ai is "1\.8\.0" — must be "catalog:"/);
});

test("a missing override entry is drift", (t) => {
  const run = check(fixture(t, { overrides: DEFAULT_OVERRIDES.filter(([name]) => name !== TELEMETRY) }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-workspace\.yaml: overrides has no @earendil-works\/pi-telemetry entry/);
});

test("catalog entries that disagree with each other stop at the source of truth", (t) => {
  const run = check(fixture(t, {
    catalog: DEFAULT_CATALOG().map(([name, value]) => [name, name === AI ? "1.7.0" : value]),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-workspace\.yaml: catalog\.@earendil-works\/pi-ai is 1\.7\.0 while catalog\.@earendil-works\/pi-agent-core is 1\.8\.0/);
});

test("a manifest that drops a pinned declaration is drift", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel === "packages/kernel/package.json") delete pkg.dependencies[CODING];
    },
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] packages\/kernel\/package\.json: @earendil-works\/pi-coding-agent is not declared \(expected "catalog:"\)/);
});

test("a lockfile importer specifier that is not the catalog version is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "      '" + AI + "':\n        specifier: " + VERSION,
      "      '" + AI + "':\n        specifier: 1.7.0",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: importers\["apps\/cli"\]\.specifier for @earendil-works\/pi-ai is 1\.7\.0 — catalog says 1\.8\.0/);
});

test("a second resolved base version in the lockfile is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "packages:\n",
      "packages:\n\n  '" + AI + "@1.7.0':\n    resolution: {integrity: sha512-y}\n",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: @earendil-works\/pi-ai resolves to 1\.7\.0 — catalog says 1\.8\.0/);
});

test("a missing importer entry is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace("  packages/store:\n", "  packages/store-renamed:\n"),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: importers\["packages\/store"\] is missing — the manifest declares PI/);
});

test("a missing catalog entry cannot be checked, so it exits 2", (t) => {
  const run = check(fixture(t, { catalog: DEFAULT_CATALOG().filter(([name]) => name !== TELEMETRY) }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-pi-version: pnpm-workspace\.yaml: catalog has no @earendil-works\/pi-telemetry entry/);
});

test("an unreadable manifest exits 2", (t) => {
  const run = check(fixture(t, { raw: { "apps/cli/package.json": "{ not json" } }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-pi-version: cannot read apps\/cli\/package\.json — fix it and rerun/);
});

test("a missing lockfile exits 2", (t) => {
  const root = fixture(t);
  rmSync(path.join(root, "pnpm-lock.yaml"));
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-pi-version: cannot read pnpm-lock\.yaml: /);
});

test("a tree with no PI declaration at all refuses to pass", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (pkg.dependencies) for (const name of [AGENT, AI, CODING]) delete pkg.dependencies[name];
      if (pkg.devDependencies) delete pkg.devDependencies[TELEMETRY];
    },
  }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: @earendil-works\/pi-agent-core is not declared/);
  assert.match(run.stderr, /refusing to pass with nothing checked/);
});

test("peer variants of one base version are not drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "        version: " + VERSION + "\n",
      "        version: " + VERSION + "(peer@2.0.0)\n",
    ),
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a version bump that only moves the catalog and lockfile passes with the manifests untouched", (t) => {
  const run = check(fixture(t, { version: "1.9.0" }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /10 PI declarations \(10 pinned\), .* 0 violations/);
});

test("a PI literal moved into peerDependencies is still drift", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel !== "apps/cli/package.json") return;
      delete pkg.dependencies[AI];
      pkg.peerDependencies = { [AI]: VERSION };
    },
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: peerDependencies\.@earendil-works\/pi-ai is "1\.8\.0" — must be "catalog:"/);
});

test("the same package in both dependency fields is drift, not an overwrite", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel !== "apps/cli/package.json") return;
      pkg.dependencies[AI] = VERSION;
      pkg.devDependencies = { [AI]: "catalog:" };
    },
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: @earendil-works\/pi-ai is declared in both dependencies and devDependencies with different values \("1\.8\.0" vs "catalog:"\) — keep one declaration/);
});

test("the same catalog: value in two dependency fields is not drift", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel !== "apps/cli/package.json") return;
      pkg.peerDependencies = { [AI]: "catalog:" };
      pkg.optionalDependencies = { [AI]: "catalog:" };
    },
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a declared package with no importer entry is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "      '" + TELEMETRY + "':\n        specifier: " + VERSION + "\n        version: " + VERSION + "\n",
      "",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: importers\["packages\/store"\]\.@earendil-works\/pi-telemetry is missing/);
});

test("a package with no name@version entry anywhere in the lockfile is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "  '" + TELEMETRY + "@" + VERSION + "':\n    resolution: {integrity: sha512-x}\n",
      "",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: no @earendil-works\/pi-telemetry entry — the manifests declare it/);
});

test("a snapshot dependency edge at a second version is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "      '" + AI + "': " + VERSION,
      "      '" + AI + "': 1.7.0",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: a snapshot depends on @earendil-works\/pi-ai@1\.7\.0 — catalog says 1\.8\.0/);
});

test("a workspace file without a catalog block exits 2", (t) => {
  const run = check(fixture(t, { workspaceYaml: "packages:\n  - \"apps/*\"\n  - \"packages/*\"\n" }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-pi-version: pnpm-workspace\.yaml has no catalog: block/);
});

test("a lockfile with no PI reference refuses to pass", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.slice(0, text.indexOf("packages:")),
  }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-pi-version: no @earendil-works\/pi-\* entry in pnpm-lock\.yaml/);
});

test("a lockfile override at another version is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "  '" + AI + "': " + VERSION + "\n",
      "  '" + AI + "': 1.7.0\n",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: overrides\.@earendil-works\/pi-ai is 1\.7\.0 — catalog says 1\.8\.0/);
});

test("a lockfile missing one of the four override entries is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "  '" + TELEMETRY + "': " + VERSION + "\n",
      "",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: overrides has no @earendil-works\/pi-telemetry entry/);
});

test("a missing lockfile still reports the drift found before it", (t) => {
  const root = fixture(t, {
    overrides: DEFAULT_OVERRIDES.map(([name, value]) => [name, name === AI ? VERSION : value]),
  });
  rmSync(path.join(root, "pnpm-lock.yaml"));
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-workspace\.yaml: overrides\.@earendil-works\/pi-ai is "1\.8\.0"/);
  assert.match(run.stderr, /cannot read pnpm-lock\.yaml/);
});

test("an importer resolved version at another base version is drift", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => text.replace(
      "        version: " + VERSION + "\n",
      "        version: 1.7.0(peer@1.0.0)\n",
    ),
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] pnpm-lock\.yaml: importers\["packages\/store"\]\.version for @earendil-works\/pi-telemetry resolves to 1\.7\.0\(peer@1\.0\.0\) — catalog says 1\.8\.0/);
});

test("a catalog range is not an approved version, so it exits 2", (t) => {
  const run = check(fixture(t, {
    catalog: DEFAULT_CATALOG().map(([name, value]) => [name, name === AI ? "^1.8.0" : value]),
  }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /catalog\.@earendil-works\/pi-ai is not a version \(\^1\.8\.0\)/);
});

test("a decoy overrides block in the first lockfile document is ignored", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => [
      "lockfileVersion: '9.0'",
      "",
      "overrides:",
      "",
      "  '" + AI + "': 1.7.0",
      "",
      "---",
      text,
    ].join("\n"),
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a CRLF lockfile with a decoy first document still reads the last one", (t) => {
  const run = check(fixture(t, {
    editLockfile: (text) => [
      "lockfileVersion: '9.0'",
      "",
      "overrides:",
      "",
      "  '" + AI + "': 1.7.0",
      "",
      "---",
      text,
    ].join("\n").replaceAll("\n", "\r\n"),
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a workspace manifest without a name stops the check", (t) => {
  const root = fixture(t, {
    raw: {
      "packages/extra/package.json": JSON.stringify({
        version: "0.0.0",
        dependencies: { [AI]: "1.8.0" },
      }, null, 2) + "\n",
    },
  });
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /workspace manifest without a name: packages\/extra\/package\.json/);
});

test("a top-level glob added to pnpm-workspace.yaml is scanned", (t) => {
  const root = fixture(t, {
    workspaceYaml: [
      "packages:",
      '  - "apps/*"',
      '  - "packages/*"',
      '  - "tools/*"',
      "",
      yamlBlock("overrides", DEFAULT_OVERRIDES),
      yamlBlock("catalog", DEFAULT_CATALOG()),
    ].join("\n"),
    raw: {
      "tools/extra/package.json": JSON.stringify({
        name: "@x/extra",
        version: "0.0.0",
        dependencies: { [AI]: VERSION },
      }, null, 2) + "\n",
    },
  });
  const run = check(root);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] tools\/extra\/package\.json: dependencies\.@earendil-works\/pi-ai is "1\.8\.0" — must be "catalog:"/);
});

test("a PI literal in optionalDependencies is drift", (t) => {
  const run = check(fixture(t, {
    editManifest(rel, pkg) {
      if (rel !== "apps/cli/package.json") return;
      delete pkg.dependencies[AI];
      pkg.optionalDependencies = { [AI]: VERSION };
    },
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: optionalDependencies\.@earendil-works\/pi-ai is "1\.8\.0" — must be "catalog:"/);
});
