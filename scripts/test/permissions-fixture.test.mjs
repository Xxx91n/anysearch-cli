// scripts/test/permissions-fixture.mjs: a path that does not exist is a real
// error, never a "this platform does not enforce permissions" skip.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makeReadOnly, makeUnreadable } from "./permissions-fixture.mjs";

test("a missing path throws instead of skipping", (t) => {
  const missing = path.join(os.tmpdir(), "ans-permissions-missing-" + process.pid + "-" + Date.now());
  assert.throws(() => makeUnreadable(t, missing), /ENOENT/);
  assert.throws(() => makeReadOnly(t, missing), /ENOENT/);
});
