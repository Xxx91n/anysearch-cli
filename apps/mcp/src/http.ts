// HTTP transport wiring for the anysearch MCP server.
//
// #112: the engine is built once at startup (createDefaultEngine) and shared,
// not one per request. Each request still gets its own McpServer + stateless
// Streamable HTTP transport (an SDK transport instance serves one connection at
// a time), but they all share that one engine, so the two better-sqlite3 handles
// inside a CompositionResult open once instead of twice per request.
// #210: the same holds for process-level tool state — the entry creates it once
// and every per-request buildServer() receives it, so the ans_chat LLM client
// cache survives across requests instead of rebuilding per request.
// #1122: daemon mode adds the shared-service boundary — loopback-only Host and
// Origin (403 before 401), loopback-only CORS reflection, bearer auth before
// body parsing, a 1 MiB JSON cap, and a redacted 500 response. Standalone HTTP
// keeps its existing contract (optional ANS_MCP_KEY, anonymous /health).
import { timingSafeEqual } from "node:crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CompositionResult } from "@anysearch-cli/kernel";
import { ANS_PROJECT_HEADER } from "@anysearch-cli/kernel/wire-headers";
import { hostIsLoopback, originIsLoopback } from "@anysearch-cli/store/loopback";
import { redactDiagnostic, writeStderr } from "./stderr.js";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { buildServer, PKG_VERSION } from "./server.js";
import { createMcpToolState, type McpToolState } from "./tool-state.js";
// Design: this body parser reads only the legacy initialize-time clientInfo;
// the primary per-request source is mcp-context.ts requestClientInfoName, and
// a stateless HTTP server cannot carry this fallback across requests (#213).
import { readClientInfoName, runWithMcpIdentity } from "./mcp-context.js";

const MAX_DAEMON_BODY_BYTES = 1024 * 1024;

function isJsonContentType(value: string | string[] | undefined): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" && /^application\/(?:[^;+\s]*\+)?json(?:\s*;|$)/i.test(raw.trim());
}

// minimal shape of an MCP request body — only clientInfo.name is read here.
interface McpRequestBody {
  method?: string;
  params?: { clientInfo?: { name?: string } };
}

/**
 * Reads clientInfo.name out of a JSON-RPC body, if it is there.
 *
 * Legacy MCP sends clientInfo only on initialize, so every other call
 * legitimately yields undefined and the observer keeps its anonymous id. A
 * modern 2026-07-28 request carries clientInfo in `_meta` instead; that path
 * is read from the SDK request context, not this body parser. The body is
 * untrusted wire data: anything that is not a non-empty string is treated as
 * absent, so a malformed payload cannot smuggle a non-string into the
 * attribution path.
 *
 * @param body Parsed JSON-RPC request body.
 * @returns The declared client name, or undefined when absent/malformed.
 */
export function extractClientInfoName(body: unknown): string | undefined {
  return readClientInfoName(((body || {}) as McpRequestBody).params?.clientInfo);
}

export interface DaemonHttpOptions {
  /** Bearer token required on every request (/mcp and /health). */
  token: string;
  /** Response body for GET /health in daemon mode. */
  health: () => unknown;
  /** Receives unexpected request errors; the caller logs them with redaction. */
  onError?: (error: unknown) => void;
  /**
   * Idle-exit activity seam (#1124): begin() runs for every POST /mcp before
   * body parsing and returns the idempotent release.
   */
  activity?: {
    begin(): () => void;
  };
}

/**
 * Constant-time bearer comparison; a length mismatch never walks the token bytes.
 *
 * Design: one comparison for standalone and daemon HTTP — a wrong-length
 * token is rejected before timingSafeEqual so a caller cannot learn a prefix.
 */
export function bearerMatches(authorization: string | undefined, token: string): boolean {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
  const presented = Buffer.from(authorization.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(token, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

function parserErrorType(error: unknown): string | undefined {
  if (error && typeof error === "object" && "type" in error && typeof error.type === "string") {
    return error.type;
  }
  return undefined;
}

function parserErrorStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    return error.status;
  }
  return undefined;
}

// createHttpApp: build the express app around ONE engine. The engine is captured
// in the closure and reused by every request; nothing here constructs one.
// The tool state is likewise captured once (#210) — one app means one process
// scope for the shared LLM client cache.
export function createHttpApp(
  engine: CompositionResult,
  state: McpToolState = createMcpToolState(),
  daemon?: DaemonHttpOptions,
): Express {
  const app = express();
  // #1124: in-flight /mcp requests are daemon idle-exit activity. An authorized
  // request counts from before body parsing until the handler's finally has
  // awaited server.close(); authenticated responses that never reach the
  // handler (400/413/404) release on finish/close. 403/401 never count.
  const trackedRequests = new WeakMap<Response, { release: () => void; handled: boolean }>();

  if (daemon) {
    app.disable("x-powered-by");
    const activity = daemon.activity;
    // Design: Host/Origin runs before auth (403-before-401) — a cross-site
    // caller never learns whether a token would pass. CORS reflects a loopback
    // Origin only, never "*"; OPTIONS answers before auth so a browser
    // preflight needs no credential.
    app.use((req, res, next) => {
      const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (!hostIsLoopback(host) || !originIsLoopback(origin)) {
        res.status(403).json({ error: { code: -32000, message: "Forbidden" } });
        return;
      }
      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, x-ans-project, MCP-Protocol-Version");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      }
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
    });
    // Auth before body parsing: an unauthenticated caller never gets a body buffered.
    app.use((req, res, next) => {
      const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (!bearerMatches(authorization, daemon.token)) {
        res.status(401).json({ error: { code: -32001, message: "Unauthorized" } });
        return;
      }
      next();
    });
    // #1124: an authorized POST /mcp is idle activity from before body parsing
    // until the handler's finally has awaited server.close(). Rejected
    // 403/401 requests never reach here, so polling with a wrong bearer cannot
    // keep the daemon alive.
    if (activity) {
      app.use((req, res, next) => {
        if (req.method === "POST" && req.path === "/mcp") {
          const tracked = { release: activity.begin(), handled: false };
          trackedRequests.set(res, tracked);
          const releaseIfUnhandled = (): void => { if (!tracked.handled) tracked.release(); };
          res.once("finish", releaseIfUnhandled);
          res.once("close", releaseIfUnhandled);
        }
        next();
      });
    }
    // Reject non-JSON bodies before parsing and only route JSON media types
    // through the 1 MiB parser.
    app.use((req, res, next) => {
      if (req.method === "POST" && !isJsonContentType(req.headers["content-type"])) {
        res.status(400).json({ error: { code: -32700, message: "Invalid JSON" } });
        return;
      }
      next();
    });
    app.use(express.json({
      limit: MAX_DAEMON_BODY_BYTES,
      type: (req) => isJsonContentType(req.headers["content-type"]),
    }));
  } else {
    app.use(express.json());

    // SECURITY: optional bearer token auth via ANS_MCP_KEY env var (CWE-306).
    const mcpKey = process.env.ANS_MCP_KEY;
    if (mcpKey) {
      app.use((req, _res, next) => {
        const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        if (!bearerMatches(authorization, mcpKey)) {
          _res.status(401).json({ error: { code: -32001, message: "Unauthorized" } });
          return;
        }
        next();
      });
    }
  }

  app.post("/mcp", async (req, res) => {
    // #1124: once the handler owns the request, only its finally releases the
    // activity — after await server.close(), not on response finish.
    const tracked = trackedRequests.get(res);
    if (tracked) tracked.handled = true;
    // stateless factory pattern: a fresh server per request, sharing the
    // startup engine and process-level tool state (#112, #210).
    // #209: stateless Streamable HTTP cancellation is signalled by closing the
    // response stream (the MCP spec's stateless cancellation mechanism). A fresh
    // server per POST has no same-connection notifications/cancelled channel,
    // so the request-scoped abort controller is the only way to stop a handler.
    const requestAbort = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableFinished) requestAbort.abort("client disconnected");
    };
    req.on("aborted", abortIfDisconnected);
    res.on("close", abortIfDisconnected);
    // A disconnect can land between app.post() and the listener registration;
    // check the already-destroyed response so that request never starts provider work.
    if (res.destroyed) requestAbort.abort("client disconnected");
    let server: McpServer | undefined;
    try {
      server = buildServer(engine, state);
      // stateless mode -- sessionIdGenerator: undefined, enableJsonResponse, keepAliveMs: 0
      const t = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        keepAliveMs: 0,
      });
      await server.connect(t);
      // #213 fallback only: legacy initialize carries clientInfo in params,
      // and the modern per-request path is read from the SDK context instead.
      // Every request is still wrapped so the fallback (and #209's signal)
      // remain available inside the tool handler.
      const clientInfoName = extractClientInfoName(req.body);
      // The host names its workspace in x-ans-project. Keep the raw header on
      // the request and let the tool that needs it resolve it.
      await runWithMcpIdentity({
        clientInfoName,
        signal: requestAbort.signal,
        projectHeader: req.headers[ANS_PROJECT_HEADER],
      }, () => t.handleRequest(req, res, req.body));
    } catch (e) {
      // #1122: never echo the internal message (it can carry paths or
      // secrets); write a redacted line to stderr even when the response
      // already went out.
      if (daemon) daemon.onError?.(e);
      else writeStderr("anysearch MCP server: request failed: " + redactDiagnostic(e));
      // A disconnected client cannot receive the 500; write it only when the
      // response is still open (the request-abort path lands here for encoding/
      // send faults after cancellation too).
      if (!res.headersSent && !res.writableEnded) {
        res.status(500).json({ error: { code: -32603, message: "Internal error" } });
      }
    } finally {
      req.off("aborted", abortIfDisconnected);
      res.off("close", abortIfDisconnected);
      try {
        // release the per-request server's listeners on EVERY path; the shared
        // engine stays open for the next request (#112 — no per-request growth).
        if (server) await server.close();
      } finally {
        trackedRequests.get(res)?.release();
      }
    }
  });

  // Health check endpoint
  app.get("/health", (_req, res) => {
    if (daemon) {
      res.json(daemon.health());
      return;
    }
    res.json({ status: "ok", server: "anysearch-mcp", version: PKG_VERSION });
  });

  if (daemon) {
    // Unknown route/method answers generic JSON instead of Express's HTML 404.
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ error: { code: -32000, message: "Not found" } });
    });
    const onError = daemon.onError;
    // Body-parser failures (413 too large, 400 malformed JSON) and any escaped
    // route error answer JSON instead of Express's HTML error page.
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) {
        onError?.(error);
        res.end();
        return;
      }
      const type = parserErrorType(error);
      const status = parserErrorStatus(error);
      if (type === "entity.too.large" || status === 413) {
        res.status(413).json({ error: { code: -32000, message: "Payload too large" } });
        return;
      }
      if (type === "entity.parse.failed" || status === 400) {
        res.status(400).json({ error: { code: -32700, message: "Invalid JSON" } });
        return;
      }
      if (status !== undefined && status >= 400 && status < 500) {
        res.status(400).json({ error: { code: -32000, message: "Bad request" } });
        return;
      }
      onError?.(error);
      res.status(500).json({ error: { code: -32603, message: "Internal error" } });
    });
  }

  return app;
}
