// Test-side HostEnv bridge for the existing composition tests. Production
// callers capture the host at their boundary; these tests either supply their
// own env or drive process.env, and both become one frozen snapshot here.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureHostEnv, envHome, makeHostEnv, type HostEnv } from "../../src/host-env";
import type { CreateEngineOptions } from "../../src/composition";

const createdHomes: string[] = [];

function testHome(): string {
  // Each call gets its own empty root: a credential file written by one test
  // must never be visible to another.
  const home = mkdtempSync(join(tmpdir(), "ans-kernel-host-"));
  createdHomes.push(home);
  return home;
}

process.on("exit", () => {
  for (const home of createdHomes) {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function testHost(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): HostEnv {
  const home = envHome(env);
  return makeHostEnv({
    env,
    cwd,
    ...(home ? {} : { home: testHome() }),
  });
}

type TestEngineOptions = Omit<CreateEngineOptions, "host"> & {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
};

/**
 * Existing tests pass the old `env` option or drive process.env. Freeze either
 * into the host the assembly now requires.
 */
export function withHost(opts: TestEngineOptions): CreateEngineOptions {
  const { env, cwd, ...rest } = opts;
  if (cwd !== undefined && env === undefined) {
    throw new TypeError("withHost requires env when cwd is supplied");
  }
  const host = env === undefined ? captureHostEnv() : testHost(env, cwd);
  return { ...rest, host };
}
