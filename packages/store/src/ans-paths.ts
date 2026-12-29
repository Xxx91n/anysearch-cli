// The one place the on-disk layout is decided: one directory per scope, named
// after the command (`ans`).
//
//   user     ~/.ans            (USERPROFILE on Windows, HOME elsewhere)
//   project  <project>/.ans
//
// Every resolver returns the current `.ans` path directly; see the Design
// comments below for why there is no pre-#323 compatibility. Builtins only:
// hook bundles are esbuild-bundled and must not pull the store index's native
// dependencies.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertDomainName } from "./domain-name.js";

/** The directory name both scopes use. */
export const ANS_DIR_NAME = ".ans";

/**
 * The user config root every credential/config reader must agree on: an
 * explicit override, else USERPROFILE (Windows), else HOME, else the real home.
 *
 * One function because two readers that disagree would read different files -
 * the resolver would look for the key the writer had just stored somewhere
 * else. An exported-but-empty value falls through, matching this repo's
 * convention for "set but blank means unset".
 *
 * This resolves ONLY the env it is given. It deliberately does not reach for
 * `process.env`: a caller that passes its own env means "this env decides", and
 * borrowing the host's HOME behind its back would point a test - or a GUI host -
 * at a directory nobody in that call wrote. Callers that have no env of their
 * own pass `process.env`.
 */
export function resolveConfigHome(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return explicit || env.USERPROFILE || env.HOME || homedir();
}

/**
 * Whether two paths name the same directory.
 *
 * Windows answers to several spellings of one directory — another drive-letter
 * case, an 8.3 short name, a junction — and comparing `join`-ed strings calls
 * those different. Callers use this to decide whether a directory IS the user
 * root, so a wrong "no" hands the user roots to the project rules.
 */
export function samePath(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 同一目录只留第一次出现的写法。
 * 用 `samePath` 比较：大小写、已有父目录的链接算同一个。
 */
export function dedupeDirs(dirs: readonly string[]): string[] {
  const kept: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    if (kept.some((seen) => samePath(seen, dir))) continue;
    kept.push(dir);
  }
  return kept;
}

function canonicalPath(target: string): string {
  const resolved = resolve(target);
  const missing: string[] = [];
  let head = resolved;
  for (;;) {
    try {
      // The nearest existing ancestor is what the filesystem can answer for;
      // `~/.ans` itself usually does not exist yet, and resolving only the leaf
      // would leave a junction in the parent unexpanded.
      return join(realpathSync.native(head), ...missing.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolved;
      missing.push(basename(head));
      head = parent;
    }
  }
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return resolveConfigHome(undefined, env);
}

/** User root: `~/.ans`. */
export function ansHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(homeOf(env), ANS_DIR_NAME);
}

/** User root for an already-resolved home directory (callers that took one as an argument). */
function ansHomeDirFor(home: string): string {
  return join(home, ANS_DIR_NAME);
}

/** Project root: `<cwd>/.ans`. */
export function ansProjectDir(cwd: string = process.cwd()): string {
  return join(cwd, ANS_DIR_NAME);
}

// ---------------------------------------------------------------------------
// User scope
// ---------------------------------------------------------------------------

// Design: rename the durable database from `anysearch.db` to `ans.db` — it matches the `ans` command and the `.ans` layout root, while the old name collided with the internal anysearch MCP provider; no backward compatibility (pre-1.0, no users), so an old file is ignored, not read, copied, or migrated.
export const ANS_DB_FILENAME = "ans.db";
/** The shared project index's file name. */
export const ANS_PROJECT_INDEX_FILENAME = "project-index.db";
/** The attribution calibration revisions directory name. */
export const ANS_ATTRIBUTION_DIR_NAME = "attribution-gold-revisions";
/** The provider credentials file. */
const CREDENTIALS_FILENAME = "credentials.json";

// Design: drop the pre-#323 directory compatibility — `~/.anysearch`, `~/.anysearch-cli`, `<project>/.anysearch`, `<project>/.anysearch-cli`, and the `<project>/domains` fallback are not resolved, migrated, or deleted; pre-1.0 with no users, so every resolver returns the current `.ans` path directly.
export function ansDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ANS_DB_FILENAME);
}

/** The database path the operator named explicitly, if any. */
export function explicitDbPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.ANS_DB_PATH?.trim();
  return explicit ? explicit : undefined;
}

/**
 * The durable database: the explicit `ANS_DB_PATH` when set, else the one the
 * layout resolves. Every entry point asks this, so the override rule exists once.
 */
export function ansDurableDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return explicitDbPath(env) ?? ansDbPath(env);
}

export function ansProjectIndexDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ANS_PROJECT_INDEX_FILENAME);
}

/** Attribution calibration revisions. */
export function ansAttributionRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ANS_ATTRIBUTION_DIR_NAME);
}

/** The CLI's persisted key=value config (`config.env`). */
export function ansConfigEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "config.env");
}

/** The user-level `[llm]` config. */
export function ansUserConfigPathFor(home: string): string {
  return join(ansHomeDirFor(home), "config.toml");
}

/** The plaintext, owner-only provider credential file. */
export function ansCredentialsPathFor(home: string): string {
  return join(ansHomeDirFor(home), CREDENTIALS_FILENAME);
}

export function ansServerTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "server-token");
}

export function ansServerRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "server.json");
}

/** Shared MCP daemon discovery files live under `~/.ans/mcp/`. */
const ANS_MCP_DIR_NAME = "mcp";

function ansMcpDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ANS_MCP_DIR_NAME);
}

/**
 * Discovery file for one Active Domain's shared MCP daemon:
 * `~/.ans/mcp/<domain>.json`. `ANS_MCP_SERVER_REGISTRY` names the file directly
 * (test override, same idea as `ANS_SERVER_REGISTRY`).
 */
export function ansMcpServerRegistryPath(env: NodeJS.ProcessEnv = process.env, domain = "default"): string {
  const name = assertDomainName(domain);
  const override = env.ANS_MCP_SERVER_REGISTRY?.trim();
  return override ? override : join(ansMcpDir(env), name + ".json");
}

/** Neutral working directory of the shared MCP daemon for one home: `<home>/.ans/mcp-neutral`. */
export function ansMcpNeutralDirFor(home: string): string {
  return join(ansHomeDirFor(home), "mcp-neutral");
}

/** Neutral working directory of the shared MCP daemon: `~/.ans/mcp-neutral`. */
export function ansMcpNeutralDir(env: NodeJS.ProcessEnv = process.env): string {
  return ansMcpNeutralDirFor(homeOf(env));
}

/** True when cwd is the shared daemon's neutral working directory for this home. */
export function isMcpNeutralCwd(cwd: string, home: string): boolean {
  return samePath(cwd, ansMcpNeutralDirFor(home));
}

export function ansSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "session");
}

export function ansUserSkillsDirFor(home: string): string {
  return join(ansHomeDirFor(home), "skills");
}

/** The user-level MEMORY.md projection. Regenerated, so write-only. */
export function ansUserMemoryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "MEMORY.md");
}

// ---------------------------------------------------------------------------
// Upgrade bookkeeping (#311)
// ---------------------------------------------------------------------------
//
// These live in the user root, never in the program directory: an upgrade
// replaces the program directory wholesale, and a record written there would
// vanish with the files it was supposed to describe.

// All three are dot-prefixed like every other internal marker in this directory
// (`.permissions.json`): they are bookkeeping, not something a user opens. One
// naming rule for the group, so `ls ~/.ans` reads the same way for all of them.

/** The pause record `ans upgrade wait` writes once the drain completes. */
export function ansUpgradePausePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ".upgrade-pause.json");
}

/** The same file for a caller that already resolved the home directory. */
export function ansUpgradeHistoryPathFor(home: string): string {
  return join(ansHomeDirFor(home), ".upgrade-history.json");
}

/** Where past `ans upgrade finish` outcomes are kept, newest first. */
export function ansUpgradeHistoryPath(env: NodeJS.ProcessEnv = process.env): string {
  return ansUpgradeHistoryPathFor(homeOf(env));
}

/** Recovery records written before an old global package is removed. */
export function ansInstallMigrationsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ".install-migrations");
}

/** The embedding model cache. Write-only. */
export function ansModelCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "models");
}

export function ansUserWiringDirFor(home: string): string {
  return join(ansHomeDirFor(home), "host-wiring");
}

/**
 * Conversation records. They live under the layout root, not beside the
 * database.
 */
export function ansPiSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), "pi-sessions");
}

// ---------------------------------------------------------------------------
// Project scope
// ---------------------------------------------------------------------------

/**
 * The project's own domain TOMLs, inside the layout root like everything else.
 * `ANS_DOMAINS_DIR` overrides this.
 */
export const ANS_DOMAINS_DIR_NAME = "domains";

/** A package root whose manifest says it is this product. */
export function isProductPackageRoot(dir: string): boolean {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return false;
  }
  if (!manifest || typeof manifest !== "object" || !("name" in manifest)) return false;
  const name = manifest.name;
  return typeof name === "string" && (name === "anysearch-cli" || name.startsWith("@anysearch-cli/"));
}

/** All three markers must sit in the same directory: a clone is not a pnpm
 * checkout by itself, and a user's pnpm monorepo is not our source tree. */
export function isRepoCheckoutRoot(dir: string): boolean {
  return isProductPackageRoot(dir)
    && existsSync(join(dir, ".git"))
    && existsSync(join(dir, "pnpm-workspace.yaml"));
}

/** Walk up from a path or source directory to the product checkout root. */
export function findRepoCheckoutRoot(start: string): string | undefined {
  let head = resolve(start);
  for (let depth = 0; depth < 8; depth++) {
    if (isRepoCheckoutRoot(head)) return head;
    const parent = dirname(head);
    if (parent === head) break;
    head = parent;
  }
  return undefined;
}

/** True when child sits inside parent (or equals it). */
export function isPathInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

export function ansProjectDomainsDir(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), ANS_DOMAINS_DIR_NAME);
}

/** Project domains dir for a cwd, or undefined when cwd is the shared daemon's neutral dir. */
export function ansProjectDomainsDirFor(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isMcpNeutralCwd(cwd, resolveConfigHome(undefined, env))) return undefined;
  return ansProjectDomainsDir(cwd);
}

/** User-level custom domain TOMLs shared by every project: `~/.ans/domains`. */
export function ansUserDomainsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ansHomeDir(env), ANS_DOMAINS_DIR_NAME);
}

/** The project-level `[llm]` config, and the marker that makes a directory a project. */
export function ansProjectConfigPath(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "config.toml");
}

export function ansProjectSkillsDir(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "skills");
}

export function ansProjectPolicyPath(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "policy.json");
}

export function ansProjectHitlPath(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "hitl.pending");
}

export function ansProjectRoutingCardPath(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "routing-card.json");
}

/** The project-level MEMORY.md projection. Regenerated, so write-only. */
export function ansProjectMemoryPath(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "MEMORY.md");
}

/** PI's per-project agent scratch directory. Write-only. */
export function ansProjectPiAgentDir(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "pi-agent");
}

export function ansProjectWiringDir(cwd: string = process.cwd()): string {
  return join(ansProjectDir(cwd), "host-wiring");
}
