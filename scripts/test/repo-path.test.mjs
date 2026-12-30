import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { isWithinRoot } from "../repo-path.mjs";

test("isWithinRoot accepts children including dot-dot-prefixed names and rejects escapes", () => {
  const root = join(process.cwd(), "repo");
  assert.equal(isWithinRoot(root, root), true);
  assert.equal(isWithinRoot(root, join(root, "src", "a.ts")), true);
  assert.equal(isWithinRoot(root, join(root, "..fixtures", "a.ts")), true);
  assert.equal(isWithinRoot(root, join(root, "..", "outside.ts")), false);
  assert.equal(isWithinRoot(root, root + "-other"), false);
});
