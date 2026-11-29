// Test-side HostEnv bridge for the existing composition tests. Production
// callers capture the host at their boundary; these tests either supply their
// own env or drive process.env, and both become one frozen snapshot here.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureHostEnv, makeHostEnv, type HostEnv } from "../../src/host-env";
import type { CreateEngineOptions } from "../../src/composition";

let fallbackHome: string | undefined;

function testHome(): string {
  // Tests that pass an env with no home only need a root that is not the
  // developer's. One shared empty directory per test process keeps this cheap;
  // tests that write credentials provide their own temp home in env.
  fallbackHome ??= mkdtempSync(join(tmpdir(), "ans-kernel-host-"));
  return fallbackHome;
}

process.on("exit", () => {
  if (fallbackHome) rmSync(fallbackHome, { recursive: true, force: true });
});

function testHost(env: NodeJS.ProcessEnv = {}, opts: { home?: string; cwd?: string } = {}): HostEnv {
  return makeHostEnv({
    env,
    cwd: opts.cwd ?? process.cwd(),
    home: (opts.home ?? "").trim() || (env.USERPROFILE ?? "").trim() || (env.HOME ?? "").trim() || testHome(),
  });
}

export type TestEngineOptions = Omit<CreateEngineOptions, "host"> & { env?: NodeJS.ProcessEnv };

/**
 * Existing tests pass the old `env` option or drive process.env. Freeze either
 * into the host the assembly now requires.
 */
export function withHost(opts: TestEngineOptions): CreateEngineOptions {
  const { env, ...rest } = opts;
  return { ...rest, host: env ? testHost(env) : captureHostEnv() };
}
