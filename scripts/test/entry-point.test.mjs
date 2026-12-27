// scripts/entry-point.mjs: realpath-based entry-point check, including fallback
// when realpath cannot resolve a path.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "../entry-point.mjs";
import { symlinkOrSkip } from "./symlink-fixture.mjs";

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

test("isEntryPoint falls back to path.resolve when realpath cannot resolve", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-entry-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "missing.mjs");
  const otherMissing = path.join(dir, "other-missing.mjs");
  const saved = process.argv[1];
  try {
    process.argv[1] = missing;
    assert.equal(isEntryPoint(pathToFileURL(missing).href), true);
    assert.equal(isEntryPoint(pathToFileURL(otherMissing).href), false);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint decodes a file URL with an escaped space", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans entry "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "entry script.mjs");
  writeFileSync(file, "// entry\n");
  const saved = process.argv[1];
  try {
    process.argv[1] = file;
    assert.equal(isEntryPoint(pathToFileURL(file).href), true);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint rejects a non-file module URL", () => {
  assert.equal(isEntryPoint("data:text/javascript,export default 1"), false);
});

test("isEntryPoint resolves a symlinked module path to the same entry", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-entry-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, "link.mjs");
  const target = fileURLToPath(new URL("../entry-point.mjs", import.meta.url));
  if (!symlinkOrSkip(t, target, link)) return;
  const saved = process.argv[1];
  try {
    process.argv[1] = target;
    assert.equal(isEntryPoint(pathToFileURL(link).href), true);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint compares paths case-insensitively on Windows", { skip: process.platform !== "win32" }, () => {
  assert.equal(isEntryPoint(pathToFileURL(process.argv[1].toUpperCase()).href), true);
});
