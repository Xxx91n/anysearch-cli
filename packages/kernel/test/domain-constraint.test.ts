// #722: a domain name that is really a path must be its own fault class.
// Before this, the loader joined `<dir>/a/../../x.toml`, so ANS_DOMAIN or the
// persisted config could point outside the domains dir; resolveDomainConstraint
// reported every such error as "broken". The three entries (CLI, MCP, plugin)
// either use this function or `domainTomlPath` in the store.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeDomainFailure, resolveDomainConstraint } from "../src/domain-constraint";

test("a path-shaped name is invalid, not a config that cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-722-constraint-"));
  try {
    const constraint = resolveDomainConstraint({ name: "a/../../x", declared: true, dirs: [dir] });
    assert.equal(constraint.state, "failed");
    if (constraint.state !== "failed") return;
    assert.equal(constraint.fault, "invalid");
    assert.equal(constraint.fatal, true, "an explicitly declared invalid name stops the work");
    assert.match(describeDomainFailure(constraint), /名字不合法/);
    assert.doesNotMatch(describeDomainFailure(constraint), /配置读不出来/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legal name with no TOML is still missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-722-constraint-"));
  try {
    const constraint = resolveDomainConstraint({ name: "docs", declared: true, dirs: [dir] });
    assert.equal(constraint.state, "failed");
    if (constraint.state !== "failed") return;
    assert.equal(constraint.fault, "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bad base blames the child's config, and quotes the offending base", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-722-constraint-"));
  try {
    writeFileSync(join(dir, "child.toml"), 'name = "child"\nbase = "../outside"\n', "utf8");
    const constraint = resolveDomainConstraint({ name: "child", declared: true, dirs: [dir] });
    assert.equal(constraint.state, "failed");
    if (constraint.state !== "failed") return;
    assert.equal(constraint.fault, "broken", "the requested name is legal; its config is not");
    // The bad base keeps the loader's existing Domain schema contract; only
    // the requested name itself earns the invalid wording.
    assert.match(constraint.reason, /Domain schema: Base domain not found/);
    assert.match(constraint.reason, /\.\.\/outside/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a base that stringifies to the requested name still counts as broken", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-722-constraint-"));
  try {
    // `base = ["docs"]` stringifies to "docs"; it must not masquerade as an
    // invalid declaration for a domain that is actually called docs.
    writeFileSync(join(dir, "docs.toml"), 'name = "docs"\nbase = ["docs"]\n', "utf8");
    const constraint = resolveDomainConstraint({ name: "docs", declared: true, dirs: [dir] });
    assert.equal(constraint.state, "failed");
    if (constraint.state !== "failed") return;
    assert.equal(constraint.fault, "broken", "a non-string base is never the requested name");
    assert.match(constraint.reason, /Base domain not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-string base is a broken config, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-722-constraint-"));
  try {
    writeFileSync(join(dir, "numbered.toml"), 'name = "numbered"\nbase = 123\n', "utf8");
    const constraint = resolveDomainConstraint({ name: "numbered", declared: true, dirs: [dir] });
    assert.equal(constraint.state, "failed");
    if (constraint.state !== "failed") return;
    assert.equal(constraint.fault, "broken", "a non-string base cannot be a name");
    assert.match(constraint.reason, /Base domain not found: 123/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
