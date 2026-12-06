// PI session-record location, compaction thresholds, and the cross-process
// session lock windows. The on-disk record shape itself lives in
// ./pi-session-record; the exports below re-export it for existing callers.
//
// The kernel reads no env, so each host (CLI, MCP) passes its own env in. The
// contract lives here once instead of being copied into both roots.
import { dirname, join } from "node:path";
import { ansPiSessionsDir, explicitDbPath } from "@anysearch-cli/store";
import { parseDecimalInt } from "@anysearch-cli/retriever/num";
import type { SessionLockWindows } from "./session-lock";

/**
 * Directory for PI's append-only JSONL session records. Defaults to
 * `pi-sessions/` under the layout root, next to the durable DB only when one was
 * named explicitly (`ANS_DB_PATH`); `ANS_PI_SESSION_DIR` overrides both.
 */
export function resolvePiSessionDir(env: NodeJS.ProcessEnv): string {
  const override = env.ANS_PI_SESSION_DIR?.trim();
  if (override) return override;
  // An explicit database path keeps its records beside it; otherwise the
  // records live under the layout root, which is what lets them survive a
  // migration that moved the directory but not the database.
  const explicitDb = explicitDbPath(env);
  if (explicitDb) return join(dirname(explicitDb), "pi-sessions");
  return ansPiSessionsDir(env);
}

// PiSessionRecord owns the on-disk record shape. These re-exports keep the old
// entry point working, so every existing import from `./pi-session` is unchanged.
export {
  AmbiguousSessionRecordError,
  PI_SESSION_FORMAT_VERSION,
  PI_SESSION_KNOWN_ENTRY_TYPES,
  describePiSessionVerdict,
  findPiSessionRecord,
  judgePiSessionRecord,
  lookupPiSessionRecord,
  repairPiSessionTornTail,
  scanPiSessionRecords,
  sessionVerdictsForDir,
} from "./pi-session-record";
export type {
  PiSessionRecordLookup,
  PiSessionRecordProblem,
  PiSessionRecordVerdict,
} from "./pi-session-record";

/**
 * Positive-integer env value, or undefined. An unparsable, zero, or negative
 * value stays undefined so the caller's default applies — never a silent 0.
 */
function positiveIntFromEnv(raw: string | undefined): number | undefined {
  const n = raw === undefined ? undefined : parseDecimalInt(raw);
  return n !== undefined && n > 0 ? n : undefined;
}

/**
 * PI compaction thresholds. The defaults are PI's own; the env overrides exist
 * so a probe or an operator can force compaction on a small context without
 * editing product code. An unparsable value stays undefined (PI's default
 * applies) rather than silently becoming 0.
 */
export function piCompactionFromEnv(env: NodeJS.ProcessEnv): { reserveTokens?: number; keepRecentTokens?: number } {
  return {
    reserveTokens: positiveIntFromEnv(env.ANS_PI_COMPACTION_RESERVE_TOKENS),
    keepRecentTokens: positiveIntFromEnv(env.ANS_PI_COMPACTION_KEEP_RECENT_TOKENS),
  };
}

/**
 * Cross-process session lock windows. `ANS_PI_LOCK_STALE_MS` bounds how
 * long a lock whose owner this machine cannot confirm is kept (default
 * 10 min); `ANS_PI_LOCK_TIMEOUT_MS` is the same-session wait cap before the
 * run fails with "session busy" (default 0, no automatic wait). Both exist so tests can
 * observe expiry and recovery in seconds; an unparsable or non-positive value
 * keeps the default rather than silently becoming 0.
 */
export function sessionLockWindowsFromEnv(env: NodeJS.ProcessEnv): SessionLockWindows {
  const windows: SessionLockWindows = {};
  const staleMs = positiveIntFromEnv(env.ANS_PI_LOCK_STALE_MS);
  const waitMs = positiveIntFromEnv(env.ANS_PI_LOCK_TIMEOUT_MS);
  if (staleMs !== undefined) windows.staleMs = staleMs;
  if (waitMs !== undefined) windows.waitMs = waitMs;
  return windows;
}

/**
 * The PI wiring every host owes the runtime, resolved from one env snapshot:
 * where the session records live, how PI compacts, the credential the provider
 * registration needs, and the working directory the session and resource loader
 * use. `env` rides back so PiAgentRuntime's domain reloader and URL-policy
 * override switch read the same frozen snapshot the session was built from.
 * Both roots call this, so the contract has one definition instead of two
 * copies drifting apart.
 */
export function piSessionOptions(
  sessionId: string | undefined,
  apiKey: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { piSessionDir?: string; piCompaction: { reserveTokens?: number; keepRecentTokens?: number }; sessionLock: SessionLockWindows; apiKey?: string; cwd: string; env: NodeJS.ProcessEnv } {
  return {
    // No handle means no record to key on, so the session stays in memory.
    piSessionDir: sessionId ? resolvePiSessionDir(env) : undefined,
    piCompaction: piCompactionFromEnv(env),
    sessionLock: sessionLockWindowsFromEnv(env),
    apiKey,
    cwd,
    env,
  };
}
