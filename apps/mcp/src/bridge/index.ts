// Thin stdio bridge (#1127): newline-delimited JSON-RPC on stdin/stdout is
// forwarded to the shared HTTP MCP daemon (`POST /mcp`).
//
// Dependency boundary (issue #1120, "Phase 2b：薄 stdio 桥" section): the
// bridge imports only Node builtins and builtins-only store/kernel subpaths —
// no engine, SQLite, MCP SDK, express, kernel/store barrels, providers or
// pi-ai. The bridge never opens the database or registers a process row; the
// daemon owns both. The daemon is spawned detached on demand (neutral cwd), and
// never killed when the bridge exits.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANS_PROJECT_HEADER, encodeProjectHeader } from "@anysearch-cli/kernel/wire-headers";
import { ansMcpNeutralDir } from "@anysearch-cli/store/paths";
import { readMcpDaemonToken, resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { readMcpServerLock, readMcpServerRegistry, type McpServerRegistryEntry } from "@anysearch-cli/store/mcp-server-registry";
import { pidIsAlive } from "@anysearch-cli/store/process-liveness";
import { resolveProjectContext } from "@anysearch-cli/store/project-context";
import { anchorDaemonPathEnv } from "../daemon-env.js";
import { StartupBackoff, bridgeDaemonEnv, type StartupFailure } from "./startup-backoff.js";

// Design: the latest legacy revision the stateless HTTP transport serves. A
// modern (2026-07-28) initialize is negotiated down by the daemon; every
// non-initialize request then carries the negotiated value, because the HTTP
// transport rejects a 2026-07-28 header with 400 before dispatch.
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const KNOWN_PROTOCOL_VERSIONS = new Set(["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", LEGACY_PROTOCOL_VERSION]);
const METHOD_INITIALIZE = "initialize";
const METHOD_CANCELLED = "notifications/cancelled";
const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_INTERNAL_ERROR = -32603;
const PROBE_TIMEOUT_MS = 2000;
const NOTIFICATION_TIMEOUT_MS = 10_000;
const DAEMON_READY_TIMEOUT_MS = 30000;
const DAEMON_READY_POLL_MS = 100;
const DRAIN_TIMEOUT_MS = 5000;

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

interface BridgeConnection {
  /** Daemon URL without a trailing slash. */
  baseUrl: string;
  token: string;
  /** Discovery instanceId and pid of the daemon this connection points at. */
  instanceId: string;
  pid: number;
}

interface SpawnedDaemon {
  /** The spawned child's pid, when spawn returned one. */
  pid: number | undefined;
  /** A spawn-level failure (missing cwd/binary) that stopped the child from running. */
  spawnError(): string | null;
  exit(): { code: number | null; signal: NodeJS.Signals | null } | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function singleLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ");
}

function idKey(id: unknown): string | null {
  if (typeof id === "number") return "n:" + id;
  if (typeof id === "string") return "s:" + id;
  return null;
}

// ES2022 libs (apps/mcp) have no Promise.withResolvers; keep the executor form.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorResponse(id: unknown, code: number, message: string): JsonRpcMessage {
  const safeId = typeof id === "string" || typeof id === "number" ? id : null;
  return { jsonrpc: "2.0", id: safeId, error: { code, message } };
}

/**
 * The daemon entry script to spawn: src/index.ts in dev, dist/index.js in the
 * built package.
 */
function mcpEntryScript(): string {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith(".ts")) return join(dirname(here), "..", "index.ts");
  // Built bundle: entry is dist/index.js at the package root.
  const beside = join(dirname(here), "index.js");
  if (existsSync(beside)) return beside;
  let dir = dirname(here);
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      const built = join(dir, "dist", "index.js");
      if (existsSync(built)) return built;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return beside;
}

function trustedDaemonBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

type HealthProbeOutcome = "healthy" | "unauthorized" | "unhealthy";

async function probeHealth(
  baseUrl: string,
  entry: McpServerRegistryEntry,
  token: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HealthProbeOutcome> {
  try {
    const response = await fetch(baseUrl + "/health", {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      try { await response.body?.cancel(); } catch { /* already closed */ }
      return "unauthorized";
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* already closed */ }
      return "unhealthy";
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unhealthy";
    const health = raw as Record<string, unknown>;
    const matches = health.status === "ok" &&
      health.server === "anysearch-mcp" &&
      health.instanceId === entry.instanceId &&
      health.domain === entry.domain &&
      health.pid === entry.pid;
    return matches ? "healthy" : "unhealthy";
  } catch {
    return "unhealthy";
  }
}

function loaderArgs(): string[] {
  const argv = process.execArgv;
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (
      (arg === "--import" || arg === "--loader" || arg === "-r" || arg === "--require") &&
      argv[i + 1] !== undefined
    ) {
      kept.push(arg, argv[++i]);
    } else if (/^(?:--import|--loader|--require|-r)=/.test(arg)) {
      kept.push(arg);
    }
  }
  return kept;
}

function spawnDaemon(env: NodeJS.ProcessEnv, warn: (line: string) => void): SpawnedDaemon {
  let pid: number | undefined;
  let spawnError: string | null = null;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const fail = (error: unknown): void => {
    spawnError = errorText(error);
  };
  try {
    const script = mcpEntryScript();
    const neutral = ansMcpNeutralDir(env);
    try {
      mkdirSync(neutral, { recursive: true, mode: 0o700 });
    } catch {
      // The daemon reports its own neutral-dir failure; still try once from here.
    }
    // daemon 自身默认 30 分钟空闲退出；显式 ANS_MCP_IDLE_MS 在桥这边校验，整个桥进程只告警一次。
    const childEnv = bridgeDaemonEnv(env, warn);
    // The daemon starts in the neutral cwd, so relative path env is anchored to
    // the bridge's cwd (the caller's workspace) before spawning.
    anchorDaemonPathEnv(childEnv, process.cwd());
    // Dev runs under tsx; pass only loader flags, never --inspect/--test.
    const args = script.endsWith(".ts")
      ? [...loaderArgs(), script, "--transport", "http", "--daemon"]
      : [script, "--transport", "http", "--daemon"];
    const child = spawn(process.execPath, args, {
      env: childEnv,
      cwd: neutral,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    pid = child.pid;
    child.on("error", fail);
    child.once("exit", (code, signal) => {
      exit = { code, signal };
    });
    child.unref();
  } catch (error) {
    fail(error);
  }
  return { pid, spawnError: () => spawnError, exit: () => exit };
}

type EntryCheck =
  | { kind: "healthy"; conn: BridgeConnection }
  | { kind: "unauthorized"; error: Error }
  | { kind: "unhealthy" };

async function inspectEntry(
  env: NodeJS.ProcessEnv,
  entry: McpServerRegistryEntry,
  domain: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<EntryCheck> {
  const baseUrl = trustedDaemonBaseUrl(entry.url);
  if (!baseUrl) return { kind: "unhealthy" };
  const token = readMcpDaemonToken(env);
  if (!token) return { kind: "unhealthy" };
  const outcome = await probeHealth(baseUrl, entry, token, timeoutMs);
  if (outcome === "healthy") {
    return { kind: "healthy", conn: { baseUrl, token, instanceId: entry.instanceId, pid: entry.pid } };
  }
  if (outcome === "unauthorized") {
    return {
      kind: "unauthorized",
      error: new Error(
        "the shared MCP daemon for domain \"" + domain + "\" at " + entry.url +
        " rejected this process's bearer token",
      ),
    };
  }
  return { kind: "unhealthy" };
}

function backoffNote(failure: StartupFailure): string {
  return failure.circuitOpen
    ? " (start circuit open for " + failure.delayMs + "ms after " + failure.attempt + " failed attempts)"
    : " (attempt " + failure.attempt + ", next start in " + failure.delayMs + "ms)";
}

function anotherDaemonStarting(env: NodeJS.ProcessEnv, domain: string, ownPid: number | undefined): boolean {
  const lock = readMcpServerLock(env, domain);
  if (!lock || lock.host !== hostname() || lock.pid === ownPid) return false;
  // A reused pid on an old lock record is not a starting daemon.
  const started = Date.parse(lock.startedAt);
  const age = Date.now() - started;
  if (!Number.isFinite(started) || age < -5000 || age > DAEMON_READY_TIMEOUT_MS + 5000) return false;
  return pidIsAlive(lock.pid);
}

function startFailure(
  backoff: StartupBackoff,
  warn: (line: string) => void,
  domain: string,
  message: string,
): Error {
  const failure = backoff.failed(Date.now());
  const full = "could not start shared daemon for domain \"" + domain + "\": " + message + backoffNote(failure);
  warn(full);
  return new Error(full);
}

/** Reuse a healthy daemon from discovery; otherwise spawn one and wait for /health. */
async function openConnection(
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void,
  backoffFor: (domain: string) => StartupBackoff,
  idleWarn: (line: string) => void,
): Promise<BridgeConnection> {
  const domain = resolveActiveDomain(env).name;
  const backoff = backoffFor(domain);
  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  const existing = readMcpServerRegistry(env, domain);
  if (existing) {
    const checked = await inspectEntry(env, existing, domain);
    if (checked.kind === "healthy") {
      backoff.connected(Date.now());
      return checked.conn;
    }
    if (checked.kind === "unauthorized") throw checked.error;
  }
  const permit = backoff.permit(Date.now());
  if (!permit.allowed) {
    const reason = permit.circuitOpen
      ? "backing off after repeated start failures (circuit open)"
      : "waiting before the next start attempt";
    throw new Error(
      "the shared MCP daemon for domain \"" + domain + "\" is " + reason +
      "; retry in " + Math.max(1, Math.ceil(permit.waitMs)) + "ms",
    );
  }
  const spawned = spawnDaemon(env, idleWarn);
  const failIfSpawnError = (): void => {
    const spawnFailure = spawned.spawnError();
    if (spawnFailure) {
      throw startFailure(backoff, warn, domain, spawnFailure);
    }
  };
  const failIfDaemonGone = (): void => {
    failIfSpawnError();
    const exited = spawned.exit();
    // 另一个桥可能已经抢到锁并正在启动；只有它没在启动时，子进程早退才算本桥失败。
    if (exited && !anotherDaemonStarting(env, domain, spawned.pid)) {
      const detail = "exited before ready (code " + String(exited.code) +
        (exited.signal ? ", signal " + exited.signal : "") + ")";
      throw startFailure(backoff, warn, domain, detail);
    }
  };
  for (;;) {
    failIfSpawnError();
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      const entry = readMcpServerRegistry(env, domain);
      if (entry) {
        const checked = await inspectEntry(env, entry, domain, Math.max(1, Math.min(PROBE_TIMEOUT_MS, remaining)));
        if (checked.kind === "healthy") {
          backoff.connected(Date.now());
          return checked.conn;
        }
        if (checked.kind === "unauthorized") throw checked.error;
      }
    }
    failIfDaemonGone();
    const exited = spawned.exit();
    if (Date.now() >= deadline) {
      const detail = exited
        ? " (spawned daemon exited with code " + String(exited.code) +
          (exited.signal ? ", signal " + exited.signal : "") + ")"
        : "";
      throw startFailure(backoff, warn, domain, "did not become ready in time" + detail);
    }
    await delay(Math.max(1, Math.min(DAEMON_READY_POLL_MS, deadline - Date.now())));
  }
}

function extractDaemonError(status: number, parsed: unknown): { code: number; message: string } {
  const fallback = status === 0 ? "anysearch MCP daemon returned an error" : "HTTP " + status;
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    const error = parsed.error;
    if (error && typeof error === "object") {
      const code = "code" in error && typeof error.code === "number" && Number.isInteger(error.code)
        ? error.code
        : RPC_INTERNAL_ERROR;
      const message = "message" in error && typeof error.message === "string" && error.message
        ? error.message
        : fallback;
      return { code, message };
    }
  }
  return { code: RPC_INTERNAL_ERROR, message: fallback };
}

/**
 * Run the bridge on this process's stdio. Resolves when stdin closes and all
 * in-flight work has settled; the daemon keeps running.
 */
export async function runBridge(): Promise<void> {
  const env = process.env;
  const warn = (line: string): void => {
    process.stderr.write("[ans-mcp bridge] " + singleLine(line) + "\n");
  };
  // 显式 ANS_MCP_IDLE_MS 只在桥进程里告警一次；每次拉起 daemon 仍按当前 env 计算。
  let warnedIdle = false;
  const warnIdleOnce = (line: string): void => {
    if (warnedIdle) return;
    warnedIdle = true;
    warn(line);
  };
  // The bridge speaks for the host project: resolve the root from this
  // process's cwd and send it as x-ans-project; the daemon runs elsewhere.
  const projectRoot = resolveProjectContext(process.cwd(), env).root;
  const backoffs = new Map<string, StartupBackoff>();
  const backoffFor = (domain: string): StartupBackoff => {
    let existing = backoffs.get(domain);
    if (!existing) {
      existing = new StartupBackoff();
      backoffs.set(domain, existing);
    }
    return existing;
  };
  let connection: BridgeConnection | null = null;
  let connecting: Promise<BridgeConnection> | null = null;
  let negotiatedVersion: string | null = null;
  const inFlight = new Map<string, AbortController>();
  let pendingTasks = 0;
  let pendingStdoutWrites = 0;
  let stdoutBackpressured = false;
  let stdinClosed = false;
  let leaving = false;

  // SIGHUP has no handler: the bridge stays out of the host's signal policy
  // beyond stdin EOF and SIGINT/SIGTERM.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") warn("stdout error: " + errorText(error));
    process.exit(error.code === "EPIPE" ? 0 : 1);
  });

  function leaveNow(code: number): void {
    if (leaving) return;
    leaving = true;
    const exit = (): void => process.exit(code);
    if (process.stdout.writableLength > 0 || stdoutBackpressured) {
      // Stop waiting if the peer never drains.
      const timer = setTimeout(() => process.exit(code), DRAIN_TIMEOUT_MS);
      process.stdout.once("drain", () => {
        clearTimeout(timer);
        exit();
      });
    } else exit();
  }

  function leaveWhenDrained(): void {
    if (!stdinClosed || pendingTasks > 0 || pendingStdoutWrites > 0 || stdoutBackpressured) return;
    // Wait for every frame's write callback, then leave even if an idle HTTP
    // keep-alive socket still holds the loop. The daemon is not touched.
    setImmediate(() => {
      if (!stdinClosed || pendingTasks > 0 || pendingStdoutWrites > 0 || stdoutBackpressured) return;
      leaveNow(0);
    });
  }

  function onFrameWritten(): void {
    pendingStdoutWrites -= 1;
    leaveWhenDrained();
  }

  function writeFrame(frame: unknown): void {
    pendingStdoutWrites += 1;
    const flushed = process.stdout.write(JSON.stringify(frame) + "\n", onFrameWritten);
    if (!flushed && !stdoutBackpressured) {
      stdoutBackpressured = true;
      process.stdin.pause();
      process.stdout.once("drain", () => {
        stdoutBackpressured = false;
        if (!stdinClosed) process.stdin.resume();
        leaveWhenDrained();
      });
    }
  }

  function invalidateConnection(conn: BridgeConnection): void {
    if (connection === conn) connection = null;
  }

  function failRequest(conn: BridgeConnection, id: unknown, message: string): void {
    invalidateConnection(conn);
    writeFrame(errorResponse(id, RPC_INTERNAL_ERROR, message));
  }

  async function ensureConnection(): Promise<BridgeConnection> {
    if (connection) return connection;
    if (!connecting) {
      connecting = openConnection(env, warn, backoffFor, warnIdleOnce).then(
        (conn) => {
          connecting = null;
          // A warm-up that lands after stdin closed must not stay cached.
          if (!stdinClosed) connection = conn;
          return conn;
        },
        (error) => {
          connecting = null;
          throw error;
        },
      );
    }
    return connecting;
  }

  // 缓存连接要跟发现记录对上，daemon 退出后下次请求重拉。
  async function connectionForRequest(): Promise<BridgeConnection> {
    if (connection) {
      const domain = resolveActiveDomain(env).name;
      const entry = readMcpServerRegistry(env, domain);
      if (
        entry &&
        entry.url === connection.baseUrl &&
        entry.instanceId === connection.instanceId &&
        entry.pid === connection.pid
      ) {
        return connection;
      }
      connection = null;
    }
    return ensureConnection();
  }

  async function postToDaemon(
    conn: BridgeConnection,
    message: JsonRpcMessage,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      Authorization: "Bearer " + conn.token,
    };
    if (message.method !== METHOD_INITIALIZE) {
      headers["MCP-Protocol-Version"] = negotiatedVersion ?? LEGACY_PROTOCOL_VERSION;
    }
    if (projectRoot) headers[ANS_PROJECT_HEADER] = encodeProjectHeader(projectRoot);
    return fetch(conn.baseUrl + "/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal,
    });
  }

  function negotiateProtocolVersion(version: unknown): string | null {
    if (typeof version !== "string") return null;
    if (version === MODERN_PROTOCOL_VERSION) return LEGACY_PROTOCOL_VERSION;
    return KNOWN_PROTOCOL_VERSIONS.has(version) ? version : null;
  }

  function emitFrame(frame: unknown, isInitialize: boolean, expectedId: unknown): number {
    if (frame === null || frame === undefined) return 0;
    if (Array.isArray(frame) || typeof frame !== "object") return 0;
    const message = frame as JsonRpcMessage;
    if (!("jsonrpc" in message)) {
      // Plain HTTP error body ({ error: { code, message } }) for a request.
      if (expectedId !== undefined && expectedId !== null) {
        const info = extractDaemonError(0, frame);
        writeFrame(errorResponse(expectedId, info.code, info.message));
        return 1;
      }
      return 0;
    }
    if (message.jsonrpc !== "2.0") return 0;
    if (typeof message.method === "string") {
      // Forward only server notifications; a server request would need a
      // response the bridge cannot route.
      if (message.id !== undefined && message.id !== null) return 0;
      writeFrame(message);
      return 0;
    }
    if (message.id !== expectedId) return 0;
    if (isInitialize && message.result && typeof message.result === "object" && "protocolVersion" in message.result) {
      // Use a supported version so later headers are accepted; 2026-07-28 is
      // rejected with 400.
      const result = message.result as Record<string, unknown>;
      negotiatedVersion = negotiateProtocolVersion(result.protocolVersion) ?? LEGACY_PROTOCOL_VERSION;
      result.protocolVersion = negotiatedVersion;
    }
    writeFrame(message);
    return 1;
  }

  async function readSse(
    response: Response,
    isInitialize: boolean,
    expectedId: unknown,
  ): Promise<{ emitted: number; failure: unknown }> {
    const body = response.body;
    if (!body) return { emitted: 0, failure: null };
    let emitted = 0;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const dataLines: string[] = [];
    const dispatchEvent = (): void => {
      if (dataLines.length === 0) return;
      const data = dataLines.join("\n");
      dataLines.length = 0;
      if (!data || data === "[DONE]") return;
      try {
        emitted += emitFrame(JSON.parse(data), isInitialize, expectedId);
      } catch {
        // Ignore non-JSON keepalive data lines.
      }
    };
    const consumeLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        dispatchEvent();
        return;
      }
      if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
    };
    const consumeBuffer = (final: boolean): void => {
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
      if (final) {
        if (buffer.length > 0) consumeLine(buffer);
        // Dispatch leftover data when the stream ends without a blank line.
        dispatchEvent();
        buffer = "";
      }
    };
    let failure: unknown = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        consumeBuffer(false);
      }
      buffer += decoder.decode();
      consumeBuffer(true);
    } catch (error) {
      failure = error;
      try { await reader.cancel(); } catch { /* already failed */ }
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
    return { emitted, failure };
  }

  async function cancelBody(response: Response): Promise<void> {
    try { await response.body?.cancel(); } catch { /* already closed */ }
  }

  async function relayRequest(
    conn: BridgeConnection,
    message: JsonRpcMessage,
    aborter: AbortController,
  ): Promise<void> {
    const id = message.id;
    const isInitialize = message.method === METHOD_INITIALIZE;
    let response: Response;
    try {
      response = await postToDaemon(conn, message, aborter.signal);
    } catch (error) {
      if (aborter.signal.aborted) return;
      failRequest(conn, id, "anysearch MCP daemon unreachable: " + errorText(error));
      return;
    }
    if (response.status === 202 || response.status === 204) {
      await cancelBody(response);
      if (aborter.signal.aborted) return;
      if (id !== undefined && id !== null) {
        writeFrame(errorResponse(id, RPC_INTERNAL_ERROR, "anysearch MCP daemon answered HTTP " + response.status + " for a request"));
      }
      return;
    }
    if (!response.ok) {
      let parsed: unknown = null;
      try { parsed = await response.json(); } catch { /* non-JSON error body */ }
      if (aborter.signal.aborted) return;
      // A client-shaped rejection (bad args, too large, bad JSON) does not mean
      // the daemon is unhealthy; only an auth failure invalidates the connection.
      if (response.status === 401 || response.status === 403) invalidateConnection(conn);
      const info = extractDaemonError(response.status, parsed);
      writeFrame(errorResponse(id, info.code, info.message));
      return;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    try {
      if (contentType.includes("text/event-stream")) {
        const { emitted, failure } = await readSse(response, isInitialize, id);
        if (aborter.signal.aborted) return;
        if (failure !== null) {
          // A result already emitted is final; a broken stream after it must
          // not produce a second frame for the same id.
          if (emitted === 0 && id !== undefined && id !== null) {
            failRequest(conn, id, "anysearch MCP daemon response failed: " + errorText(failure));
          } else {
            invalidateConnection(conn);
          }
          return;
        }
        if (emitted === 0 && id !== undefined && id !== null) {
          failRequest(conn, id, "anysearch MCP daemon closed the response stream without a result");
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        if (!aborter.signal.aborted) {
          failRequest(conn, id, "anysearch MCP daemon returned invalid JSON");
        }
        return;
      }
      if (aborter.signal.aborted) return;
      if (emitFrame(parsed, isInitialize, id) === 0 && id !== undefined && id !== null) {
        failRequest(conn, id, "anysearch MCP daemon returned no JSON-RPC response");
      }
    } catch (error) {
      if (aborter.signal.aborted) return;
      failRequest(conn, id, "anysearch MCP daemon response failed: " + errorText(error));
    }
  }

  async function postNoReply(conn: BridgeConnection, message: JsonRpcMessage): Promise<void> {
    // Notifications are fire-and-forget; a bounded wait keeps stdin EOF from
    // hanging on a daemon that never answers one.
    const response = await postToDaemon(conn, message, AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS));
    await cancelBody(response);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) invalidateConnection(conn);
      warn("daemon answered HTTP " + response.status + " for " + (message.method ?? "client response"));
    }
  }

  async function handleMessage(rawMessage: unknown): Promise<void> {
    if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: RPC_INVALID_REQUEST, message: "Invalid Request" } });
      return;
    }
    const message = rawMessage as JsonRpcMessage;
    const hasId = message.id !== undefined && message.id !== null;
    const hasMethod = typeof message.method === "string";
    const idIsValid = !hasId || typeof message.id === "string" || typeof message.id === "number";
    const isResponse = hasId && !hasMethod && (("result" in message) !== ("error" in message));
    if (message.jsonrpc !== "2.0" || !idIsValid || (!hasMethod && !isResponse)) {
      writeFrame(errorResponse(message.id, RPC_INVALID_REQUEST, "Invalid Request"));
      return;
    }
    if (message.method === METHOD_CANCELLED) {
      // Stateless HTTP cancellation closes the response stream; it is never a
      // separate POST.
      const params = message.params;
      const requestId = params && typeof params === "object" && "requestId" in params ? params.requestId : undefined;
      const key = idKey(requestId);
      if (key) inFlight.get(key)?.abort("cancelled by client");
      return;
    }
    const isRequest = hasMethod && hasId;
    pendingTasks += 1;
    try {
      if (isRequest) {
        const key = idKey(message.id);
        const aborter = new AbortController();
        if (key) inFlight.set(key, aborter);
        try {
          const conn = await connectionForRequest();
          await relayRequest(conn, message, aborter);
        } catch (error) {
          if (!aborter.signal.aborted) {
            writeFrame(errorResponse(message.id, RPC_INTERNAL_ERROR, errorText(error)));
          }
        } finally {
          if (key && inFlight.get(key) === aborter) inFlight.delete(key);
        }
      } else {
        // Notification or client response: forward, expect 202 and no frame.
        let conn: BridgeConnection | undefined;
        try {
          conn = await connectionForRequest();
          await postNoReply(conn, message);
        } catch (error) {
          const name = error instanceof Error ? error.name : "";
          if (conn) invalidateConnection(conn);
          warn((name === "TimeoutError" || name === "AbortError" ? "message timed out: " : "message failed: ") + errorText(error));
        }
      }
    } finally {
      pendingTasks -= 1;
      leaveWhenDrained();
    }
  }

  function dispatch(line: string): void {
    const text = line.trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: RPC_PARSE_ERROR, message: "Parse error" } });
      return;
    }
    if (Array.isArray(parsed)) {
      // MCP dropped JSON-RPC batching and the stateless HTTP transport rejects
      // batch bodies; one Invalid Request frame is the honest answer.
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: RPC_INVALID_REQUEST, message: "Invalid Request" } });
      return;
    }
    void handleMessage(parsed);
  }

  // Leaving the bridge never kills the daemon.
  process.once("SIGINT", () => leaveNow(130));
  process.once("SIGTERM", () => leaveNow(143));

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => dispatch(line));
  rl.on("close", () => {
    stdinClosed = true;
    leaveWhenDrained();
  });
  process.stdin.on("error", (error) => {
    warn("stdin error: " + errorText(error));
    stdinClosed = true;
    rl.close();
    leaveWhenDrained();
  });

  // Warm the connection eagerly so a cold daemon starts before the first
  // request, but do not hold stdin EOF hostage to it.
  void ensureConnection().catch((error) => {
    warn("shared daemon unavailable: " + errorText(error));
  });
}
