// Local service identity: where the plugin server keeps its token, which
// address it published, and where the shared project index lives.
//
// Design: one token and one published address per installation under ~/.ans,
// plus one user-level index database — a per-project token and a cwd-derived
// port made every new directory a guessing game, and the server could not
// answer for a project other than its start directory (S3).
//
// This module is the single source for every entry point that talks to the
// local service (plugin hooks, the plugin server, dsh, and the MCP recall
// fallback). It uses only node builtins so hook bundles (esbuild) and the
// bundled apps can include it without pulling the store's native dependencies.
// The directory names themselves live in ans-paths.ts (#323).
//
// Both the token and the address belong to the installation, not to a project
// directory: one file per user root, read by every project's hooks.
// ANS_SERVER_URL and ANS_SERVER_TOKEN stay the explicit override channel.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ansConfigEnvPath,
  ansHomeDir,
  ansProjectIndexDbPath,
  ansServerRegistryPath,
  ansServerTokenPath,
  isPathInside,
} from "./ans-paths.js";
import { loopbackUrl } from "./loopback.js";
import { applyOwnerOnly, currentUserSid, errorText, verifyOwnerOnly, warnOwnerOnlyOnce } from "./file-protection.js";
import { pidIsAlive } from "./process-liveness.js";
import { ensureUserRootProtected, permissionsRecordUsable, readPermissionsRecord } from "./user-root-permissions.js";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:33333";

/**
 * The CLI's persisted key=value config (`~/.ans/config.env`). `ans domain`
 * writes ANS_DOMAIN here, which is the product's own switch.
 */
export function configEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return ansConfigEnvPath(env);
}

/** The persisted Active Domain name, when `ans domain` wrote one. */
export function readPersistedDomain(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let content: string;
  try {
    content = readFileSync(configEnvPath(env), "utf8");
  } catch {
    return undefined;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^ANS_DOMAIN=(.*)$/);
    if (match) return match[1]!.trim() || undefined;
  }
  return undefined;
}

export interface ActiveDomain {
  /** The name in force: the declared one, or the product's `default` convention. */
  name: string;
  /** The name the operator declared, or undefined when nobody did. */
  declaredName?: string;
  declared: boolean;
}

/**
 * Which domain this process runs under. One definition for every entry — the
 * CLI, the MCP server, the plugin server and the hook bundles all ask here.
 *
 * The persisted selection counts: `ans domain research` writes `config.env`, and
 * a long-lived process that only read its own start-time env would keep gating
 * URLs against the domain the user already left. An explicit `ANS_DOMAIN` still
 * wins, including an explicitly empty one — that is how a test or a script says
 * "no domain here", and falling back to the file would overrule it.
 *
 * Builtins only, so hook bundles can import it (same rule as this file's other
 * helpers).
 */
export function resolveActiveDomain(env: NodeJS.ProcessEnv = process.env): ActiveDomain {
  const explicit = env.ANS_DOMAIN;
  const declaredName = explicit !== undefined
    ? (explicit.trim() || undefined)
    : (readPersistedDomain(env) ?? undefined);
  return { name: declaredName ?? "default", ...(declaredName ? { declaredName } : {}), declared: !!declaredName };
}

/** One token for this installation; every project's hooks read the same file. */
export function serverTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return ansServerTokenPath(env);
}

/** The address record the running server writes; ANS_SERVER_REGISTRY overrides (tests). */
export function serverRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ANS_SERVER_REGISTRY?.trim();
  return override ? override : ansServerRegistryPath(env);
}

/**
 * The project index lives in the user root, so the server, the CLI and
 * every project's hooks read and write the same table. Per-project isolation
 * comes from the project_path column, not from a per-directory database.
 * ANS_PROJECT_DB stays the explicit override channel.
 */
export function projectIndexDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ANS_PROJECT_DB?.trim();
  return override ? override : ansProjectIndexDbPath(env);
}

export interface ResolvedToken {
  token: string;
  generated: boolean;
  path: string;
}

/** Read the installation token without creating one (clients that must not write). */
export function readServerToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.ANS_SERVER_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const value = readFileSync(serverTokenPath(env), "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Read-only daemon client token: ANS_MCP_KEY > ANS_SERVER_TOKEN > token file; never mints one. */
export function readMcpDaemonToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const mcpKey = env.ANS_MCP_KEY?.trim();
  if (mcpKey) return mcpKey;
  return readServerToken(env);
}

function explicitMcpBearer(env: NodeJS.ProcessEnv): string | null {
  const mcpKey = env.ANS_MCP_KEY?.trim();
  if (mcpKey) return mcpKey;
  const serverToken = env.ANS_SERVER_TOKEN?.trim();
  return serverToken || null;
}

/** Read-only MCP Bearer: `ANS_MCP_KEY` > `ANS_SERVER_TOKEN` > `~/.ans/server-token`; does not create the token file. */
export function readMcpBearer(env: NodeJS.ProcessEnv = process.env): string | null {
  return explicitMcpBearer(env) ?? readServerToken(env);
}

/** Whether ANS_MCP_KEY or ANS_SERVER_TOKEN explicitly provides the bearer. */
export function hasExplicitMcpBearer(env: NodeJS.ProcessEnv = process.env): boolean {
  return explicitMcpBearer(env) !== null;
}

/** Read the published address without creating anything or contacting the server. */
export function readPublishedServerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ANS_SERVER_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const registry = readServerRegistry(env);
  if (registry) return registry.url;
  return DEFAULT_SERVER_URL;
}

function tokenProtectionWarning(path: string, reason: string): void {
  warnOwnerOnlyOnce("token:" + path,
    "[anysearch] 安装令牌 " + path + " 没能收紧权限（" + reason + "）；同机其他账户可能读得到它。" +
    "设 ANS_SERVER_TOKEN 可以绕过这个文件，或删掉它让下次运行重新生成。");
}

/**
 * On Windows the SID whose ACE the token must keep; "" on POSIX (mode bits are
 * the boundary). Null means the SID could not be read and the caller was warned.
 */
function tokenSubject(displayPath: string): string | null {
  if (process.platform !== "win32") return "";
  try {
    return currentUserSid();
  } catch (error) {
    tokenProtectionWarning(displayPath, errorText(error));
    return null;
  }
}

/** Apply and verify owner-only on a token file; best-effort, never throws. */
function protectTokenFile(path: string, displayPath: string = path): void {
  const applied = applyOwnerOnly(path, "file");
  if (!applied.ok) {
    tokenProtectionWarning(displayPath, applied.reason);
    return;
  }
  const subject = tokenSubject(displayPath);
  if (subject === null) return;
  const verified = verifyOwnerOnly(path, subject);
  if (!verified.ok) tokenProtectionWarning(displayPath, verified.reason);
}

/**
 * A healthy, fresh root record written by this account means the token inherits a
 * verified boundary, so a hook process does not spawn whoami/icacls per event.
 */
function tokenInheritsVerifiedRoot(path: string, env: NodeJS.ProcessEnv): boolean {
  const record = readPermissionsRecord(ansHomeDir(env));
  if (!record || !record.ok || !permissionsRecordUsable(record)) return false;
  return record.roots.some((root) => isPathInside(path, root));
}

// Paths already checked in this process, for the record-unhealthy case where one
// long-lived process would otherwise spawn icacls on every resolve.
const verifiedTokenPaths = new Set<string>();
// Paths whose SID lookup was attempted recently: a second resolve must not spawn
// whoami again (350-900ms on Windows). Failures back off (5, 10, 20, 40, 60min
// cap) so a permanently broken whoami is not retried every fixed interval from a
// long-lived server, while a transient failure still recovers.
const TOKEN_CHECK_BASE_MS = 5 * 60 * 1000;
const TOKEN_CHECK_MAX_MS = 60 * 60 * 1000;
const attemptedTokenPaths = new Map<string, { attempts: number; nextAt: number }>();

/** Tests only: forget the per-process token check memo between cases. */
export function resetLocalServiceTokenChecksForTest(): void {
  verifiedTokenPaths.clear();
  attemptedTokenPaths.clear();
}

/**
 * Verify an existing token without changing it. A token written before the ACL
 * pass must not be rejected - refusing would break every hook on a FAT or a
 * roaming home. A healthy root record covers the token via inheritance and is not
 * re-read here; otherwise check once per process, retrying a failed attempt with
 * the 5min-doubling/1h-capped backoff above, allowing inherited DACLs but still
 * reporting an explicit broad ACE on the file itself.
 */
function verifyExistingToken(path: string, env: NodeJS.ProcessEnv): void {
  if (tokenInheritsVerifiedRoot(path, env)) return;
  if (verifiedTokenPaths.has(path)) return;
  const now = Date.now();
  const prev = attemptedTokenPaths.get(path);
  if (prev !== undefined && now < prev.nextAt) return;
  const attempts = (prev?.attempts ?? 0) + 1;
  attemptedTokenPaths.set(path, {
    attempts,
    nextAt: now + Math.min(TOKEN_CHECK_BASE_MS * 2 ** (attempts - 1), TOKEN_CHECK_MAX_MS),
  });
  const subject = tokenSubject(path);
  if (subject === null) return;
  verifiedTokenPaths.add(path);
  const result = verifyOwnerOnly(path, subject, { allowInherited: true });
  if (!result.ok) tokenProtectionWarning(path, result.reason);
}

export function resolveServerToken(env: NodeJS.ProcessEnv = process.env): ResolvedToken {
  const path = serverTokenPath(env);
  const fromEnv = env.ANS_SERVER_TOKEN;
  if (fromEnv && fromEnv.trim()) return { token: fromEnv.trim(), generated: false, path };
  // A token minted before the rename is still this installation's token:
  // `serverTokenPath` resolves to it, so this reads it instead of minting a
  // second one the running server would reject.
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) {
      verifyExistingToken(path, env);
      return { token: existing, generated: false, path };
    }
  }
  const token = randomBytes(32).toString("hex"); // 256-bit
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // First token creation is the cold path: make sure the root pass has run (a
  // healthy record is a cheap read), so the root boundary exists before a
  // database can live here.
  ensureUserRootProtected(env);
  // Design: publish the first token with an exclusive hard link — two first-run
  // processes must not each mint a token and overwrite the other, or the losing
  // server keeps a token the shared file no longer matches (401 until restart).
  // The loser reads the winner's file.
  //
  // On the hard-link path the empty temp file is protected and verified BEFORE the
  // token goes in, so no unprotected copy of the secret ever lands on disk. A
  // filesystem without hard links falls back to writing the target directly and
  // tightening it afterwards, so that path has a short unprotected window.
  const tmp = join(dirname(path), ".server-token." + process.pid + "." + randomBytes(6).toString("hex"));
  try {
    writeFileSync(tmp, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
    protectTokenFile(tmp, path);
    writeFileSync(tmp, token + "\n", { encoding: "utf8" });
    try {
      linkSync(tmp, path);
      verifyExistingToken(path, env);
      return { token, generated: true, path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
        // Hard links unsupported on some filesystems: fall back to exclusive create.
        try {
          // Publish content atomically first; an empty file would look like a
          // crashed first write to another process.
          writeFileSync(path, token + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
          protectTokenFile(path);
          verifyExistingToken(path, env);
          return { token, generated: true, path };
        } catch (fallbackError) {
          if ((fallbackError as NodeJS.ErrnoException)?.code !== "EEXIST") throw fallbackError;
        }
      }
      const existing = readFileSync(path, "utf8").trim();
      if (existing) {
        verifyExistingToken(path, env);
        return { token: existing, generated: false, path };
      }
      // An empty file is a crashed first write; protect it, then replace it.
      protectTokenFile(path);
      writeFileSync(path, token + "\n", { encoding: "utf8" });
      verifyExistingToken(path, env);
      return { token, generated: true, path };
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

export interface McpDaemonToken {
  token: string;
  /** True only when this call minted the install token. */
  generated: boolean;
  /** Install-token file path; null when an env override supplied the token. */
  path: string | null;
}

/**
 * Bearer token for a shared MCP daemon.
 * Design: `ANS_MCP_KEY` (trimmed non-empty) overrides everything; blank is
 * unset. Otherwise `ANS_SERVER_TOKEN` (trimmed), then `resolveServerToken`.
 */
export function resolveMcpDaemonToken(env: NodeJS.ProcessEnv = process.env): McpDaemonToken {
  const explicit = explicitMcpBearer(env);
  if (explicit) return { token: explicit, generated: false, path: null };
  const resolved = resolveServerToken(env);
  return { token: resolved.token, generated: resolved.generated, path: resolved.path };
}

export interface ServerRegistryEntry {
  url: string;
  pid?: number;
  startedAt?: string;
}

/** Read the published address, ignoring a record whose process is gone. */
export function readServerRegistry(env: NodeJS.ProcessEnv = process.env): ServerRegistryEntry | null {
  try {
    const raw = JSON.parse(readFileSync(serverRegistryPath(env), "utf8")) as Partial<ServerRegistryEntry>;
    const url = typeof raw.url === "string" ? loopbackUrl(raw.url) : null;
    if (!url) return null;
    if (typeof raw.pid === "number" && !pidIsAlive(raw.pid)) return null;
    return {
      url,
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    };
  } catch {
    return null;
  }
}

/** Publish the address the server actually bound. Returns the file path. */
export function writeServerRegistry(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const origin = loopbackUrl(url);
  if (!origin) throw new Error("server registry only accepts a loopback http(s) URL");
  const path = serverRegistryPath(env);
  const entry: ServerRegistryEntry = { url: origin, pid: process.pid, startedAt: new Date().toISOString() };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), "." + basename(path) + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
  try {
    writeFileSync(tmp, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
  return path;
}

/** Remove our own record; leave a record another process published. */
export function clearServerRegistry(env: NodeJS.ProcessEnv = process.env): void {
  const path = serverRegistryPath(env);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ServerRegistryEntry>;
    if (typeof raw.pid === "number" && raw.pid !== process.pid) return;
    unlinkSync(path);
  } catch {
    // Already gone or unreadable: nothing to clean up.
  }
}

export interface ServerEndpoint {
  url: string;
  token: string;
  source: "env" | "registry" | "default";
}

/** 本机 HTTP 服务 `/health` 探测的结果。 */
export type LocalHealthProbe =
  | { kind: "ok"; body: object }
  | { kind: "not_ok" }
  | { kind: "unauthorized"; status: number }
  | { kind: "http"; status: number }
  | { kind: "network"; message: string }
  | { kind: "invalid"; message: string };

/** Probe a loopback service's /health with a Bearer token; defaults to 2 seconds. */
export async function probeLocalHealth(url: string, token: string, timeoutMs = 2000): Promise<LocalHealthProbe> {
  const origin = loopbackUrl(url);
  if (!origin) return { kind: "network", message: "不是 loopback 地址，没探" };
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 2000;
  let response: Response;
  try {
    response = await fetch(origin + "/health", {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(effectiveTimeout),
    });
  } catch (error) {
    return { kind: "network", message: errorText(error) };
  }
  const discard = async () => {
    try {
      await response.body?.cancel();
    } catch { /* already closed */ }
  };
  if (response.status === 403) {
    await discard();
    return { kind: "http", status: 403 };
  }
  if (response.status === 401) {
    await discard();
    return { kind: "unauthorized", status: 401 };
  }
  if (!response.ok) {
    await discard();
    return { kind: "http", status: response.status };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    await discard();
    const errorName = error && typeof error === "object" && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
    if (errorName === "TimeoutError" || errorName === "AbortError") {
      return { kind: "network", message: errorText(error) };
    }
    return { kind: "invalid", message: errorText(error) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "not_ok" };
  if (!("status" in parsed) || parsed.status !== "ok") return { kind: "not_ok" };
  return { kind: "ok", body: parsed };
}

/** Explicit env wins, then the published address, then the documented default. */
export function resolveServerEndpoint(env: NodeJS.ProcessEnv = process.env): ServerEndpoint {
  const { token } = resolveServerToken(env);
  const fromEnv = env.ANS_SERVER_URL?.trim();
  if (fromEnv) return { url: fromEnv.replace(/\/+$/, ""), token, source: "env" };
  const registry = readServerRegistry(env);
  if (registry) return { url: registry.url, token, source: "registry" };
  return { url: DEFAULT_SERVER_URL, token, source: "default" };
}
