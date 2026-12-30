// Shared MCP HTTP daemon startup (#1122): per-domain identity, discovery file,
// bearer auth, single-instance guard, and default-port fallback.
//
// Design: one daemon per Active Domain bound to 127.0.0.1 — a healthy daemon
// found for the same domain refuses a second start, while a stale record (dead
// pid, wrong host, unreachable /health) is taken over by publishing our own
// record after listen. Discovery cleanup removes only this process's record,
// so a concurrent daemon's file is never deleted.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { hostname } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { Express } from "express";
import { pendingLateSettlements, pendingMemoryWrites, type CompositionResult } from "@anysearch-cli/kernel";
import { buildId, ensureMcpNeutralDir, registerTeardown, runTeardown, type BuildInfo, type TaskRegistry } from "@anysearch-cli/store";
import {
  acquireMcpServerLock,
  clearMcpServerRegistry,
  readMcpServerRegistry,
  releaseMcpServerLock,
  writeMcpServerRegistry,
  type McpServerLockRecord,
  type McpServerRegistryEntry,
} from "@anysearch-cli/store/mcp-server-registry";
import { resolveActiveDomain, resolveMcpDaemonToken } from "@anysearch-cli/store/local-service";
import { createHttpApp } from "./http.js";
import { changedDiskBuildId, mcpBuildInfo, mcpBuildInfoFile } from "./mcp-process.js";
import { PKG_VERSION } from "./server.js";
import { redactDiagnostic, writeStderr } from "./stderr.js";
import type { McpToolState } from "./tool-state.js";
import { inFlightMcpTaskCount } from "./mcp-task.js";
import {
  DEFAULT_ACTIVE_WAIT_MS,
  DEFAULT_MCP_IDLE_MS,
  hasUpgradePauseRecord,
  parseIdleMs,
  runIdleShutdown,
  startIdleExit,
  waitForActiveZero,
  type IdleExitWatch,
} from "./idle-exit.js";

export interface DaemonHealth {
  status: "ok";
  server: "anysearch-mcp";
  version: string;
  buildId: string | null;
  commit: string | null;
  builtAt: string | null;
  pid: number;
  startedAt: string;
  instanceId: string;
  domain: string;
}

export interface StartDaemonOptions {
  port: number;
  /** False when the port is the documented default and may fall back to an ephemeral one. */
  portSpecified: boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  /** Post-listen server errors take the same startup-failure exit path. */
  fatal?: (error: unknown) => void;
  /** 空闲退出钩子：先结束进程记录，最后退出进程。 */
  idleExit?: {
    endProcessRecord(): void;
    exit(code: number): void;
  };
  /** 覆盖 build-info.json 路径；默认读本进程同目录下那份。 */
  buildInfoFile?: string;
}

export interface DaemonHandle {
  url: string;
  port: number;
  server: Server;
  entry: McpServerRegistryEntry;
  health: DaemonHealth;
  /** Stop listening and clear our discovery record; idempotent. */
  close(): Promise<void>;
}

const DAEMON_PATH_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "ANS_DB_PATH",
  "ANS_DOMAINS_DIR",
  "ANS_PI_SESSION_DIR",
  "ANS_MODEL_CACHE",
  "ANS_MCP_SERVER_REGISTRY",
  "ANS_SERVER_REGISTRY",
  "ANS_PROJECT_DB",
  "ANS_ATTRIBUTION_GOLD_REVISION_ROOT",
] as const;

// Design: 切到 ~/.ans/mcp-neutral 前，先把相对路径 env 按启动目录转成绝对路径 —
// 相对 HOME/USERPROFILE 也跟着启动目录走，用户根不会漂到中性目录里；:memory: 保持内存库（进程记录和引擎各用各的）。
export function anchorDaemonPathEnv(
  env: NodeJS.ProcessEnv = process.env,
  base: string = process.cwd(),
): void {
  for (const key of DAEMON_PATH_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined) continue;
    const value = raw.trim();
    if (raw !== value) env[key] = value;
    if (!value || isAbsolute(value)) continue;
    if ((key === "ANS_DB_PATH" || key === "ANS_PROJECT_DB") && value === ":memory:") continue;
    env[key] = resolve(base, value);
  }
}

// Design: 共享 daemon 待在 ~/.ans/mcp-neutral，目录没设成 0700/owner-only 就直接启动失败 —
// 中性目录不能依赖启动项目的配置或权限。
export function enterDaemonNeutralCwd(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => process.stderr.write(message),
): string {
  const dir = ensureMcpNeutralDir(env, warn);
  process.chdir(dir);
  return dir;
}

const DAEMON_PROBE_TIMEOUT_MS = 2000;

interface HealthProbe {
  status: "ok";
  server: "anysearch-mcp";
  pid?: number;
  domain?: string;
  instanceId?: string;
}

type HealthProbeOutcome =
  | { kind: "healthy"; health: HealthProbe }
  | { kind: "unauthorized" }
  | { kind: "unhealthy" };

async function probeDaemonHealth(url: string, token: string, timeoutMs = DAEMON_PROBE_TIMEOUT_MS): Promise<HealthProbeOutcome> {
  try {
    const response = await fetch(url.replace(/\/+$/, "") + "/health", {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      try { await response.body?.cancel(); } catch { /* already consumed or closed */ }
      return { kind: "unauthorized" };
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* already consumed or closed */ }
      return { kind: "unhealthy" };
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "unhealthy" };
    if (!("status" in raw) || raw.status !== "ok") return { kind: "unhealthy" };
    if (!("server" in raw) || raw.server !== "anysearch-mcp") return { kind: "unhealthy" };
    const health: HealthProbe = { status: "ok", server: "anysearch-mcp" };
    if ("pid" in raw && typeof raw.pid === "number") health.pid = raw.pid;
    if ("domain" in raw && typeof raw.domain === "string") health.domain = raw.domain;
    if ("instanceId" in raw && typeof raw.instanceId === "string") health.instanceId = raw.instanceId;
    return { kind: "healthy", health };
  } catch {
    return { kind: "unhealthy" };
  }
}

function listenDaemon(
  app: Express,
  opts: {
    port: number;
    portSpecified: boolean;
    warn: (message: string) => void;
    fatal?: (error: unknown) => void;
  },
): Promise<{ server: Server; port: number }> {
  // ES2022 libs (apps/mcp) have no Promise.withResolvers; keep the executor form.
  // Design: an explicit --port that is busy fails; only the unspecified default
  // port falls back to an ephemeral port — the operator's chosen port is never
  // silently changed.
  return new Promise((resolve, reject) => {
    let settled = false;
    let fallbackTried = false;
    let server: Server | undefined;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    function onListening(): void {
      if (settled || !server) return;
      settled = true;
      server.off("error", onError);
      // Keep a persistent handler: a post-listen server error must not become
      // an uncaught exception.
      const active = server;
      active.on("error", (error) => {
        if (opts.fatal) opts.fatal(error);
        else opts.warn("HTTP server error: " + redactDiagnostic(error));
      });
      const address = active.address();
      const port = typeof address === "object" && address ? address.port : opts.port;
      resolve({ server: active, port });
    }

    function onError(error: NodeJS.ErrnoException): void {
      if (settled) return;
      if (!opts.portSpecified && error.code === "EADDRINUSE" && !fallbackTried) {
        fallbackTried = true;
        opts.warn("port " + opts.port + " is in use; falling back to an ephemeral port");
        try {
          server?.listen(0, "127.0.0.1");
        } catch (retryError) {
          fail(retryError);
        }
        return;
      }
      fail(error);
    }

    try {
      server = app.listen(opts.port, "127.0.0.1");
      server.on("error", onError);
      server.once("listening", onListening);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * Start a shared daemon for the Active Domain. Throws on startup failure so
 * the entry can run its exit drain and exit 1.
 */
export async function startDaemon(
  engine: CompositionResult,
  toolState: McpToolState,
  opts: StartDaemonOptions,
): Promise<DaemonHandle> {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((message: string) => {
    writeStderr("[warn] " + message);
  });
  const idleMs = parseIdleMs(env.ANS_MCP_IDLE_MS, DEFAULT_MCP_IDLE_MS, (line) => warn(line));
  const idleExit = {
    endProcessRecord: opts.idleExit?.endProcessRecord ?? (() => { /* no process record wired */ }),
    exit: opts.idleExit?.exit ?? ((code: number) => process.exit(code)),
  };
  const active = resolveActiveDomain(env);
  const domain = active.name;
  const startedAt = new Date().toISOString();
  const instanceId = randomUUID();
  // Design: 启动时读一次执行版本定死 buildLabel，空闲检查时重读同一路径看磁盘 — 进程执行的代码不会变，磁盘文件会随升级被换掉。
  const buildInfoFile = opts.buildInfoFile ?? mcpBuildInfoFile();
  const buildInfo: BuildInfo | null = mcpBuildInfo(buildInfoFile);
  const buildLabel = buildInfo ? buildId(buildInfo) : null;
  const auth = resolveMcpDaemonToken(env);
  if (auth.generated && auth.path) {
    warn("anysearch MCP server: generated a 256-bit server token at " + auth.path + " (set ANS_SERVER_TOKEN to pin it)");
  }

  // One daemon per domain: a record whose owner answers /health with the same
  // instanceId is healthy, so refuse a second start. A 401/403 answer proves a
  // daemon is up with a different bearer, so refuse without stealing its lock;
  // an unreachable or unhealthy owner is stale and may be taken over.
  const existing = readMcpServerRegistry(env, domain);
  let stalePid: number | undefined;
  if (existing) {
    let outcome = await probeDaemonHealth(existing.url, auth.token);
    if (outcome.kind === "unhealthy") {
      // One transient timeout must not turn a live daemon into a stale record.
      outcome = await probeDaemonHealth(existing.url, auth.token);
    }
    if (outcome.kind === "healthy") {
      const healthProbe = outcome.health;
      const matches = healthProbe.instanceId === existing.instanceId &&
        healthProbe.domain === existing.domain &&
        healthProbe.pid === existing.pid;
      if (matches) {
        throw new Error(
          "a shared MCP daemon is already running for domain \"" + domain + "\" at " + existing.url +
          " (pid " + existing.pid + ")",
        );
      }
      // A healthy responder with another instanceId is a stale record, not
      // the recorded daemon; fall through without bypassing a live lock.
    }
    if (outcome.kind === "unauthorized") {
      throw new Error(
        "a shared MCP daemon is running for domain \"" + domain + "\" at " + existing.url +
        " but rejected this process's bearer token",
      );
    }
    if (outcome.kind === "unhealthy") stalePid = existing.pid;
  }

  // Design: acquire the per-domain singleton lock after the healthy-daemon
  // probe — concurrent starters still leave one holder, while an unhealthy
  // record's pid lets the takeover pass the live-pid lock check.
  const lockRecord: McpServerLockRecord = { pid: process.pid, host: hostname(), startedAt, instanceId };
  if (!acquireMcpServerLock(lockRecord, env, domain, stalePid === undefined ? {} : { stalePid })) {
    throw new Error("another shared MCP daemon is starting or running for domain \"" + domain + "\"");
  }
  const clearDiscovery = (): void => {
    clearMcpServerRegistry(env, domain);
  };
  const releaseLock = (): void => {
    releaseMcpServerLock(lockRecord, env, domain);
  };
  let httpServer: Server | undefined;
  const closeHttp = (): void => {
    if (!httpServer) return;
    try { httpServer.closeIdleConnections?.(); } catch { /* optional on older Node */ }
    try { httpServer.close(); } catch { /* already closed */ }
  };
  const cleanup = (): void => {
    closeHttp();
    try { clearDiscovery(); } finally { releaseLock(); }
  };
  // 三条 teardown 分开登记，任何退出路径都按序关服务、清自己的发现、放锁。
  const disposeClose = registerTeardown(closeHttp);
  const disposeDiscovery = registerTeardown(clearDiscovery);
  const disposeLock = registerTeardown(releaseLock);
  const disposeTeardown = (): void => {
    disposeClose();
    disposeDiscovery();
    disposeLock();
  };
  // POST /mcp 从解析 body 前算活动，handler finally 才算完；/health 不算。
  let idleWatch: IdleExitWatch | undefined;
  let inFlightHttpRequests = 0;
  const requestActivity = {
    begin(): () => void {
      let released = false;
      inFlightHttpRequests += 1;
      idleWatch?.touch();
      return () => {
        if (released) return;
        released = true;
        inFlightHttpRequests -= 1;
        idleWatch?.touch();
      };
    },
  };
  const activeCount = (): number =>
    inFlightHttpRequests + inFlightMcpTaskCount() + pendingMemoryWrites();
  const upgradePaused = (): boolean => {
    try {
      const store = engine?.store as { createTaskRegistry?: () => TaskRegistry } | undefined;
      const registry = store?.createTaskRegistry?.();
      if (registry?.gateState?.()) return true;
    } catch {
      // 读不到升级状态就当升级还没结束，先不退。
      return true;
    }
    return hasUpgradePauseRecord(env);
  };
  const closeServer = async (): Promise<void> => {
    const activeServer = httpServer;
    if (!activeServer || !activeServer.listening) return;
    const closed = new Promise<void>((resolve) => {
      try {
        activeServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try { activeServer.closeIdleConnections?.(); } catch { /* 旧版 Node 没有这个方法 */ }
    // 1 秒后还有残留连接就强制断开，免得 close() 一直不回调。
    const force = setTimeout(() => {
      try { activeServer.closeAllConnections?.(); } catch { /* 旧版 Node 没有这个方法 */ }
    }, 1000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };

  try {
    const health: DaemonHealth = {
      status: "ok",
      server: "anysearch-mcp",
      version: PKG_VERSION,
      buildId: buildLabel,
      commit: buildInfo ? buildInfo.commit : null,
      builtAt: buildInfo ? buildInfo.builtAt : null,
      pid: process.pid,
      startedAt,
      instanceId,
      domain,
    };

    const app = createHttpApp(engine, toolState, {
      token: auth.token,
      health: () => ({ ...health }),
      activity: requestActivity,
      onError: (error) => { warn("daemon request failed: " + redactDiagnostic(error)); },
    });
    const listener = await listenDaemon(app, {
      port: opts.port,
      portSpecified: opts.portSpecified,
      warn,
      ...(opts.fatal ? { fatal: opts.fatal } : {}),
    });
    const { server, port } = listener;
    httpServer = server;

    const url = "http://127.0.0.1:" + port;
    const entry: McpServerRegistryEntry = {
      version: 1,
      url: new URL(url).origin,
      pid: process.pid,
      startedAt,
      buildId: buildLabel,
      domain,
      host: hostname(),
      instanceId,
    };
    try {
      writeMcpServerRegistry(entry, env);
    } catch (error) {
      warn("could not publish MCP daemon discovery (" + redactDiagnostic(error) + ") — the daemon keeps serving");
    }

    let closed = false;
    const handle: DaemonHandle = {
      url: entry.url,
      port,
      server,
      entry,
      health,
      close: async () => {
        if (closed) return;
        closed = true;
        idleWatch?.stop();
        try {
          await closeServer();
        } finally {
          disposeTeardown();
          cleanup();
        }
      },
    };
    idleWatch = startIdleExit({
      idleMs,
      activeCount,
      lateSettlementPending: () => pendingLateSettlements() > 0,
      upgradePaused,
      changedBuildId: () => changedDiskBuildId(buildLabel, buildInfoFile),
      onError: (error) => { warn("idle exit failed: " + redactDiagnostic(error)); },
      shutdown: async () => {
        await runIdleShutdown({
          stopTimer: () => idleWatch?.stop(),
          closeServer,
          clearDiscovery,
          activeCount,
          waitForIdle: () => waitForActiveZero(activeCount, {
            waitMs: DEFAULT_ACTIVE_WAIT_MS,
            onTimeout: () => warn(
              "idle exit: active work still running after " + Math.round(DEFAULT_ACTIVE_WAIT_MS / 1000) + "s; continuing shutdown",
            ),
          }),
          endProcessRecord: () => idleExit.endProcessRecord(),
          runTeardown: () => runTeardown(),
          releaseLock,
          exit: () => idleExit.exit(0),
        });
      },
    });
    return handle;
  } catch (error) {
    disposeTeardown();
    cleanup();
    throw error;
  }
}
