// The one positive-whole-int rule the request deadline, archive row ids, lock
// pids and anchor ids all read. It is a leaf with no imports, so the store and
// kernel can share it without pulling a graph in; these cases pin the boundary
// here rather than borrowing another package's test.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { isPositiveWholeInt, parseDecimalInt } from "../src/num";

test("whole numbers above zero pass", () => {
  for (const good of [1, 2, 1234, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isPositiveWholeInt(good), true, good + " is a positive whole int");
  }
});

test("everything else is refused", () => {
  for (const bad of [0, -0, -1, 0.5, 1.5, -2.5, NaN, Infinity, -Infinity, "1", null, undefined, {}, [], true]) {
    assert.equal(isPositiveWholeInt(bad), false, JSON.stringify(bad) + " must be refused");
  }
});

test("the guard narrows the type", () => {
  const raw: unknown = 7;
  // Compiles only because the predicate is `n is number`; a plain boolean would
  // not narrow `raw` for the arithmetic below.
  assert.equal(isPositiveWholeInt(raw) ? raw + 1 : null, 8);
});

// The decimal read the env-var readers and the summary id parser share. Number()
// alone would take "0x10" as 16 and round past 2^53; this one refuses both.
test("plain decimal integers pass", () => {
  for (const [raw, want] of [["1", 1], ["0", 0], ["1234", 1234], [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER]] as const) {
    assert.equal(parseDecimalInt(raw), want, JSON.stringify(raw));
  }
});

test("anything that is not a plain decimal integer is refused", () => {
  for (const raw of ["", " 7", "7 ", " 7 ", "0x10", "1e3", "1.5", "-1", "+1", "1_000", "abc", "007x", String(Number.MAX_SAFE_INTEGER + 1)]) {
    assert.equal(parseDecimalInt(raw), undefined, JSON.stringify(raw) + " must be refused");
  }
});

// The leaf has to stay import-free: process-liveness, the config write path and
// the lock paths import it so the package barrel (typebox under it) stays out of
// their graph, and an import added here would undo that with no other red.
test("the leaf imports nothing", () => {
  const source = readFileSync(new URL("../src/num.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*(?:import|export)\b.*\bfrom\b/m);
  assert.doesNotMatch(source, /\brequire\(/);
});
