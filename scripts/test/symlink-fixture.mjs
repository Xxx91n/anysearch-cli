import { symlinkSync } from "node:fs";

/**
 * Create a symlink, or skip the current test when the environment forbids it.
 * Returns false after t.skip(); callers must return when it returns false.
 */
export function symlinkOrSkip(t, target, link) {
  try {
    symlinkSync(target, link);
    return true;
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      t.skip("symlink creation not permitted in this environment");
      return false;
    }
    throw error;
  }
}
