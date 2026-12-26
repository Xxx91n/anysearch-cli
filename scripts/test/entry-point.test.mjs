// scripts/entry-point.mjs: realpath-based entry-point check, including fallback
// when realpath cannot resolve a path.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "../entry-point.mjs";

test("isEntryPoint matches the running entry path", () => {
  assert.equal(isEntryPoint(pathToFileURL(process.argv[1]).href), true);
});

test("isEntryPoint rejects another path and an empty argv[1]", () => {
  assert.equal(
    isEntryPoint(pathToFileURL(path.join(path.dirname(process.argv[1]), "not-entry.mjs")).href),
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
  const saved = process.argv[1];
  try {
    process.argv[1] = missing;
    assert.equal(isEntryPoint(pathToFileURL(missing).href), true);
  } finally {
    process.argv[1] = saved;
  }
});
