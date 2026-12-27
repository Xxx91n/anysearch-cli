// Where the product keeps its user-level files, for the release and ops scripts.
//
// The product's answer is `packages/store/src/ans-paths.ts`, and this is the
// scripts' copy of just the rules those scripts need. It exists because a
// standalone `.mjs` script cannot import a TypeScript module without a loader,
// and four scripts each spelling out the same chain is how #323 happened in the
// first place. `packages/store/test/ans-home-parity.test.ts` compares the two,
// so a rename on one side and not the other fails there instead of in production.

import os from "node:os";
import path from "node:path";

const NEW_DIR = ".ans";
const DB_FILENAME = "ans.db";
const ATTRIBUTION_DIR = "attribution-gold-revisions";

/** The user's home directory: USERPROFILE (Windows), else HOME, else the platform's. */
export function resolveHome(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

/** The user-level database file. */
export function ansDbPath(env = process.env) {
  const home = resolveHome(env);
  return path.join(home, NEW_DIR, DB_FILENAME);
}

/** A user-level directory under the layout root. */
export function ansDataDirPath(name, env = process.env) {
  const home = resolveHome(env);
  return path.join(home, NEW_DIR, name);
}

/** The attribution calibration revisions directory. */
export function ansAttributionRoot(env = process.env) {
  return ansDataDirPath(ATTRIBUTION_DIR, env);
}

export { NEW_DIR, DB_FILENAME, ATTRIBUTION_DIR };
