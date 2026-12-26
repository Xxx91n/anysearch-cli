import { symlinkSync } from "node:fs";

/** Create a symlink or skip the current test when this environment forbids it. */
export function symlinkOrSkip(t, target, link) {
  try {
    symlinkSync(target, link);
    return true;
  } catch {
    t.skip("symlink creation not permitted in this environment");
    return false;
  }
}
