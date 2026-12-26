// scripts/entry-point.mjs: realpath-based entry-point check, including fallback
// when realpath cannot resolve a path.
import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "../entry-point.mjs";

test("isEntryPoint matches the running entry path", () => {
  assert.equal(isEntryPoint(pathToFileURL(process.argv[1]).href), true);
});

test("isEntryPoint rejects another path, a missing path, and an empty argv[1]", () => {
  assert.equal(
    isEntryPoint(pathToFileURL(path.join(path.dirname(process.argv[1]), "not-entry.mjs")).href),
    false,
  );
  assert.equal(
    isEntryPoint(pathToFileURL(path.join(os.tmpdir(), "ans-entry-other-" + process.pid + ".mjs")).href),
    false,
  );
  const saved = process.argv[1];
  try {
    process.argv[1] = "";
    assert.equal(isEntryPoint(pathToFileURL(saved).href), false);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint falls back to path.resolve when realpath cannot resolve", () => {
  const missing = path.join(os.tmpdir(), "ans-entry-missing-" + process.pid + ".mjs");
  const otherMissing = path.join(os.tmpdir(), "ans-entry-other-missing-" + process.pid + ".mjs");
  const saved = process.argv[1];
  try {
    process.argv[1] = missing;
    assert.equal(isEntryPoint(pathToFileURL(missing).href), true);
    assert.equal(isEntryPoint(pathToFileURL(otherMissing).href), false);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint rejects a non-file module URL", () => {
  assert.equal(isEntryPoint("data:text/javascript,export default 1"), false);
});

test(
  "isEntryPoint resolves a symlinked module path to the same entry",
  { skip: process.platform === "win32" ? "Windows symlink creation may need privileges" : false },
  (t) => {
    const root = os.tmpdir();
    const link = path.join(root, "ans-entry-link-" + process.pid + ".mjs");
    symlinkSync(process.argv[1], link);
    t.after(() => rmSync(link, { force: true }));
    assert.equal(isEntryPoint(pathToFileURL(link).href), true);
  },
);

test("isEntryPoint compares paths case-insensitively on Windows", { skip: process.platform !== "win32" }, () => {
  assert.equal(isEntryPoint(pathToFileURL(process.argv[1].toUpperCase()).href), true);
});
