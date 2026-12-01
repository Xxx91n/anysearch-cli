#!/usr/bin/env node
// Anysearch plugin server: long-running process for hooks IPC.
// hooks core handler不碰SQLite. 写库收敛到长驻server进程.
// Endpoints:
// POST /recall — search project index (for preheat); requires the project scope
// POST /index — write entries to project index (for PostToolUse distill); requires a project
// GET /health — liveness check
// POST /purge — purge project index for one project path
// GET /policy?project=<root> — URL policy for that explicit project
// Bearer token auth on all endpoints.
//
// #307: the index write and the policy audit are this service's POST-WORK.
// Both run under a follow-up task row (role=business, origin=follow-up,
// entry=server) in the shared durable DB. They differ in who waits:
// `/index` answers only after its row ends; the `/policy` audit runs BEHIND
// the answer (the hook's 3-second policy budget must not be spent on a store
// write). `/purge` is a caller-initiated request, not a tail, so it keeps its
// synchronous behaviour and registers no follow-up task.
//
// Design: every project-scoped request names its project and the server
// refuses one that cannot — a shared long-running process cannot tell the
// caller's workspace from its own start directory, and guessing would put one
// project's rules or records into another project's answers (S3).
// The bearer token and the published address belong to the installation.
//
// The token and the published address belong to the installation (see
// server/token.ts). The project index is one user-level database; isolation
// comes from the project_path column on every read and write. A request that
// cannot name its project is refused instead of falling back to another
// project's rows or to the directory this process happened to start in.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ProjectIndexStore } from "../store/project-index-store.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { clearServerRegistry, projectIndexDbPath, resolveServerToken, writeServerRegistry } from "./token.js";
import { createPostWorkTracker, openPostWorkRegistry, type PostWorkOutcome } from "./post-work.js";
import { parseDrainMs, runShutdown } from "./shutdown.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { RECALL_MAX_PROJECT_PATHS } from "@anysearch-cli/store/limits";
import { ansDurableDbPath, ansProjectPolicyPath, buildId, defaultDomainsDirs, domainTomlPath, domainSourceVersions, emitConfigChangeAudit, ensureAnsLayoutOrExit, ensureOwnerOnlyDb, isInvalidDomainNameError, loadPolicyFromToml, policyCacheApplies, readBuildInfo, resolveProjectContext, resolveUrlPolicy, writePolicyCache, readPolicyCacheEnvelope, type PolicySourceVersion, type UrlPolicy } from "@anysearch-cli/store";
// parseAndValidateHeaders lives in the hook bundle module so the wire format
// stays single-source across hook outbound and server inbound.
import { parseAndValidateHeaders } from "../hooks/propagation.js";

// Move the pre-#323 directories into ~/.ans before the token and the index are
// resolved; a failure is loud, because the server must not start on a layout it
// could not establish. This sits after the imports and before the first path is
// read — not "the first statement that runs", since imported modules initialize
// first, so keep path reads out of their top level.
ensureAnsLayoutOrExit("[anysearch]");

const REQUESTED_PORT = Number(process.env.ANS_SERVER_PORT || 33333);
const HOST = process.env.ANS_SERVER_HOST || "127.0.0.1";
// the server never runs open. ANS_SERVER_TOKEN wins; otherwise the installation
// token is generated once under the user config root and shared by every hook.
const RESOLVED_TOKEN = resolveServerToken();
const TOKEN = RESOLVED_TOKEN.token;
const MAX_BODY_BYTES = 1024 * 1024;
const DB_PATH = projectIndexDbPath();

// The index holds retrieved snippets; keep its directory and file owner-only
// before the store creates them, then pass again after WAL turns on so the
// sidecars get the same treatment.
try { ensureOwnerOnlyDb(DB_PATH); } catch { mkdirSync(dirname(DB_PATH), { recursive: true }); }
const store = new ProjectIndexStore(DB_PATH);
try { ensureOwnerOnlyDb(DB_PATH); } catch { /* best-effort */ }

const OBS_DB = ansDurableDbPath();

// #307: this service's post-work runs under task records like every other
// entry. The registry is opened once, on its own connection to the same
// durable DB (the one the policy audit writes), and the service's own lifetime
// is a process record — not a task. A broken registry degrades to "work runs,
// nothing recorded" and says so once; it never stops the service.
//
// #311: this service records WHICH build it is running, read once from the
// bundle that is actually loaded. A hook service that outlives an upgrade keeps
// saying the old build, which is what makes "installed vs running" a real
// answer instead of a guess. A bundle with no stamp records nothing rather than
// borrowing the version of whatever is on disk now.
const SELF_DIR = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
const SELF_BUILD_INFO = readBuildInfo(join(SELF_DIR, "..", "build-info.json"));
const postWork = createPostWorkTracker(
  openPostWorkRegistry(OBS_DB),
  SELF_BUILD_INFO ? buildId(SELF_BUILD_INFO) : undefined,
);
postWork.start();

// OBS_DB permissions are tightened at startup by openPostWorkRegistry above —
// unless that call is the one that fails, in which case nothing ran and the
// lazy pass below is what covers the first /policy audit write (best-effort,
// once, and it also re-checks the success case at no cost).
let obsDbEnsured = false;

interface ProjectPolicy {
  policy: UrlPolicy;
  tomlPath: string;
  cachePath: string;
  /** The Active Domain name this policy was read under. */
  domainName: string;
  /** The declaration files this policy was read from, for the cache envelope. */
  sources: PolicySourceVersion[];
  /** False when the project has no TOML at all (an empty policy, not a declaration). */
  tomlExists: boolean;
}

// A project's URL policy is read from that project's own domains TOML. The
// parse is per request (event-driven, no TTL), and the materialized cache sits
// inside the same project so a hook in project B never consumes A's rules.
//
// #306: a cached copy is only used when it can be shown to still describe this
// project's current declaration — same project, same TOML versions. A parse
// failure means the declaration just changed, so the cache is by definition
// older than the thing that broke: the request fails closed instead of
// answering with rules nobody confirmed.
function readProjectPolicy(projectRoot: string): ProjectPolicy {
  // The persisted selection counts: `ans domain research` must reach this
  // long-lived process too, or the URL gate keeps enforcing the domain the user
  // left while the cache check compares "default" to "default" and passes.
  const sourceOpts = { env: process.env, cwd: projectRoot };
  const domainName = resolveActiveDomain(sourceOpts.env).name;
  const dirs = defaultDomainsDirs(sourceOpts.env, sourceOpts.cwd);
  const tomlPath = domainTomlPath(sourceOpts.cwd, domainName, dirs, sourceOpts.env);
  const cachePath = ansProjectPolicyPath(projectRoot);
  if (existsSync(tomlPath)) {
    try {
      return { policy: loadPolicyFromToml(tomlPath, sourceOpts.env), tomlPath, cachePath, domainName, sources: domainSourceVersions(tomlPath, dirs, sourceOpts), tomlExists: true };
    } catch (e) {
      const cached = readPolicyCacheEnvelope(cachePath);
      if (cached) {
        const applies = policyCacheApplies(cached, { projectRoot, domainName });
        if (applies.ok) {
          process.stderr.write("[anysearch] WARN: domain TOML parse failed; using cached policy materialized_at=" + cached.materialized_at + ": " + (e instanceof Error ? e.message : String(e)) + "\n");
          return { policy: resolveUrlPolicy({ tomlHosts: cached.allow, denyHosts: cached.deny, env: sourceOpts.env }), tomlPath, cachePath, domainName, sources: cached.sources, tomlExists: true };
        }
        process.stderr.write("[anysearch] cached policy rejected (" + applies.reason + "); refusing to answer for " + projectRoot + "\n");
      }
      throw e; // no usable cache -> fail-closed (D3)
    }
  }
  // No TOML at all: nobody declared a URL policy for this project, which is a
  // legal state — no allow list means no domain cap, so the hook judges by deny
  // alone rather than inventing rules from a cache for a file that is gone.
  return { policy: resolveUrlPolicy({ tomlHosts: [], env: sourceOpts.env }), tomlPath, cachePath, domainName, sources: domainSourceVersions(tomlPath, dirs, sourceOpts), tomlExists: false };
}
// Last policy version seen per project, so the audit row names the project
// whose rules changed.
const policyVersions = new Map<string, string>();
let envIgnoredAudited = false; // D7: config:env_override_ignored once per session

// T2 #177: this process is intentionally NOT an engine composition entry point. The
// hooks/server surface only touches the project-index store and the policy
// cache; it has no resumable chat/agent session to key a budget ledger row or a
// resume anchor on. Not injecting sessionId/BudgetLedger is therefore the
// declared fail-open path (the engine gates stay closed), not an oversight.
// The wired-session paths are `ans chat` (CLI) and `ans_chat` (MCP).

// constant-time bearer compare. A wrong-length token is rejected without
// walking the bytes, so a caller cannot learn a prefix from response timing.
function authed(req: IncomingMessage): boolean {
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  const presented = Buffer.from(auth.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(TOKEN, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

// a browser page on any origin can reach 127.0.0.1, so the server refuses a
// non-loopback Host (DNS-rebinding) or a non-loopback Origin (cross-site). A native client sends
// no Origin - those stay allowed.
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
function hostIsLoopback(host: string | undefined): boolean {
  if (!host) return false;
  const bare = host.replace(/^\[/, "[").replace(/\]:\d+$/, "]").replace(/:\d+$/, "").toLowerCase();
  return LOOPBACK_HOSTNAMES.has(bare);
}
function originIsLoopback(origin: string | undefined): boolean {
  if (!origin) return true; // no Origin = native client (allow)
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// hard body cap - refuse rather than buffer an unbounded body.
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    let bytes = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        // stop buffering but keep draining so the 413 can still be written.
        tooLarge = true;
        data = "";
        return;
      }
      if (!tooLarge) data += chunk;
    });
    req.on("end", () => {
      if (tooLarge) reject(new Error("request body exceeds " + MAX_BODY_BYTES + " bytes"));
      else resolve(data);
    });
    req.on("error", (e) => reject(e));
  });
}

type ProjectResolution = { ok: true; root: string } | { ok: false; error: string };

// A client-supplied string is a project only after it resolves to a real
// project root on this machine. An unknown identity is reported, never
// replaced with "some other project" or with this process's start directory.
// The bearer token is the authorization boundary; this check stops accidental
// cross-project use, not a local process that already holds the token.
function resolveProject(raw: unknown): ProjectResolution {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, error: "project identity required" };
  if (!isAbsolute(value)) return { ok: false, error: "project path must be absolute: " + value };
  // No HostEnv snapshot in this process; project walks read the live env.
  const context = resolveProjectContext(value, process.env);
  if ("reason" in context) return { ok: false, error: "project identity unavailable: " + context.reason };
  return { ok: true, root: context.root };
}

// /recall accepts one project (the normal scoped read) or an explicit list
// (the cross-project read the caller asked for). Both at once is ambiguous.
function resolveRecallScope(body: Record<string, unknown>): { ok: true; roots: string[] } | { ok: false; error: string } {
  const singleRaw = body.projectPath;
  const single = typeof singleRaw === "string" ? singleRaw.trim() : "";
  const many: unknown[] = Array.isArray(body.projects) ? body.projects : [];
  if (single && many.length > 0) return { ok: false, error: "pass either projectPath or projects, not both" };
  if (!single && many.length === 0) return { ok: false, error: "project identity required: pass projectPath (or an explicit projects list)" };
  const raw: unknown[] = single ? [single] : many;
  const roots: string[] = [];
  for (const item of raw) {
    const resolved = resolveProject(item);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (!roots.includes(resolved.root)) roots.push(resolved.root);
  }
  if (roots.length === 0) return { ok: false, error: "project identity required" };
  if (roots.length > RECALL_MAX_PROJECT_PATHS) {
    return { ok: false, error: "too many projects in one recall (max " + RECALL_MAX_PROJECT_PATHS + ")" };
  }
  return { ok: true, roots };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * #307: run one request's post-work under a follow-up task.
 *
 * The task row exists before the work runs and ends after it settles, so the
 * record never claims an end over work still in flight. Callers decide whether
 * the HTTP answer waits for it:
 * - `/index` already wrote synchronously before answering, so waiting keeps
 *   the old contract;
 * - `/policy` must NOT wait: the hook that reads it has a 3-second budget while
 *   a contended audit write can take longer, so waiting would turn a slow audit
 *   into "policy unreachable" on the hook side. `runPostWorkLater` is the
 *   deferral for that case.
 *
 * `isFailure` lets a work function report a failure by returning it (the audit
 * helper stays fail-open; the per-entry index loop counts rejected rows) —
 * without it those paths would end the row as exit 0 over a reported problem.
 */
function runPostWork<T>(
  kind: string,
  sessionId: string,
  work: () => T | Promise<T>,
  opts: { parentTaskId?: string; isFailure?: (result: T) => boolean } = {},
): Promise<{ result: T; outcome: PostWorkOutcome }> {
  return postWork.run<T>(kind, {
    sessionId,
    ...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}),
    ...(opts.isFailure ? { isFailure: opts.isFailure } : {}),
  }, work);
}

/**
 * Start post-work only AFTER this turn returns to the event loop, so the HTTP
 * answer goes out first.
 *
 * Why the extra hop is required: `postWork.run` begins with a synchronous
 * SQLite INSERT and `emitConfigChangeAudit` constructs its store synchronously.
 * Merely not awaiting the promise still runs all of that inside the handler,
 * before the response is written — the "runs behind the answer" claim would be
 * false and the hook's 3-second policy budget would pay for it. Deferring to a
 * macrotask puts the whole unit after `sendJson`.
 *
 * The count is taken HERE, before the deferral (see `runLater`), so a stop
 * signal in the gap still waits for this unit instead of exiting over it.
 */
function runPostWorkLater<T>(
  kind: string,
  sessionId: string,
  work: () => T | Promise<T>,
  opts: { isFailure?: (result: T) => boolean } = {},
): void {
  postWork.runLater<T>(kind, {
    sessionId,
    ...(opts.isFailure ? { isFailure: opts.isFailure } : {}),
  }, work);
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // 403-before-401. Host/Origin rejection is a trust-boundary decision and
  // must precede the auth challenge (Resilio model), so a cross-site caller never learns whether a
  // token would have been accepted. CORS is reflected for loopback origins only - never "*".
  const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const reqHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
  if (!hostIsLoopback(reqHost) || !originIsLoopback(reqOrigin)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden: non-loopback host/origin" }));
    return;
  }
  if (reqOrigin) {
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (!authed(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  try {
    // Parsing stays inside the try: a malformed request target is one bad
    // request (400), never an uncaught throw that takes the server down.
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, { status: "ok", timestamp: Date.now() });
      return;
    }

    if (url.pathname === "/policy" && req.method === "GET") {
      // The policy belongs to the project the caller names, not to this
      // process's start directory. No project = no policy answer.
      const project = resolveProject(url.searchParams.get("project"));
      if (!project.ok) { sendJson(res, 400, { error: project.error }); return; }
      let resolvedPolicy: ReturnType<typeof readProjectPolicy>;
      try {
        resolvedPolicy = readProjectPolicy(project.root);
      } catch (e) {
        // A declared-but-invalid name is the same fault the CLI reports; answer
        // it as a client error instead of letting it become an uncaught 500.
        if (!isInvalidDomainNameError(e)) throw e;
        sendJson(res, 400, { error: e.message });
        return;
      }
      const { policy, tomlPath, cachePath, domainName, sources, tomlExists } = resolvedPolicy;
      // Ensure OBS_DB permissions before any audit write (best-effort, once).
      if (!obsDbEnsured) {
        obsDbEnsured = true;
        try { ensureOwnerOnlyDb(OBS_DB); } catch { /* best-effort */ }
      }
      // #307: the audit rows are this request's post-work. They used to be
      // fire-and-forget, so nothing could tell whether they landed and an
      // upgrade could not see them at all. They now run under a follow-up task
      // whose end says whether the write really happened.
      //
      // The answer does NOT wait: the hook that reads this policy has a
      // 3-second budget, while an audit write opens its own connection and can
      // wait on a contended store. `runPostWorkLater` puts the WHOLE unit —
      // the row insert included — after this turn returns, so none of it runs
      // before the response is written.
      const incoming = parseAndValidateHeaders(req);
      if (policy.envHostsIgnored) {
        process.stderr.write("[anysearch] WARN: ANS_URL_ALLOWLIST set but ANS_ALLOW_ENV_OVERRIDE not enabled; env hosts ignored\n");
        if (!envIgnoredAudited) {
          envIgnoredAudited = true;
          runPostWorkLater("server.policy_audit", incoming.sessionId, () =>
            emitConfigChangeAudit(OBS_DB, {
              actor: "server", source: "env", path: tomlPath,
              change: { before: null, after: "config:env_override_ignored" },
              policyVersion: policy.policyVersion,
              traceId: incoming.traceId,
              sessionId: incoming.sessionId,
            }),
            // The audit helper stays fail-open by contract; its return value
            // is what says whether the row landed.
            { isFailure: (written) => !written });
        }
      }
      if (policy.envHostsApplied > 0) {
        process.stderr.write("[anysearch] info: env override active: " + policy.envHostsApplied + " hosts\n");
      }
      const before = policyVersions.get(project.root);
      policyVersions.set(project.root, policy.policyVersion);
      // First sight of a project is the baseline, not a change; only a later
      // version difference is recorded as an audit row.
      if (before !== undefined && policy.policyVersion !== before) {
        // server path: extract traceId/sessionId from inbound
        // headers so the audit row links back to the same logical request the
        // caller initiated. traceparentValid=false means the client sent garbage;
        // parseAndValidateHeaders already substituted a fresh random traceId.
        runPostWorkLater("server.policy_audit", incoming.sessionId, () =>
          emitConfigChangeAudit(OBS_DB, {
            actor: "server", source: "toml", path: tomlPath,
            change: { before, after: policy.policyVersion },
            policyVersion: policy.policyVersion,
            traceId: incoming.traceId,
            sessionId: incoming.sessionId,
          }),
          { isFailure: (written) => !written });
      }
      // `domain` lets the hook check that it and this process agree on the Active
      // Domain before trusting these rules; the cached path already compares it.
      const body = { allow: policy.allow, deny: policy.deny, policy_version: policy.policyVersion, project: project.root, domain: domainName };
      // A project with no TOML at all gets an empty policy. Writing that would
      // overwrite the last usable envelope and keep it rejected after the file
      // comes back (its sources are all "-1"), so a temporary absence writes
      // nothing: the old envelope stays, and version checks reject it if the
      // declaration really changed.
      if (tomlExists) writePolicyCache(cachePath, policy, { projectRoot: project.root, domainName, sources });
      sendJson(res, 200, body);
      return;
    }

    if (url.pathname === "/recall" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const query = String(body.query || "");
      const limit = Number(body.limit) || 10;
      if (!query) { sendJson(res, 400, { error: "query required" }); return; }
      const scope = resolveRecallScope(body);
      if (!scope.ok) { sendJson(res, 400, { error: scope.error }); return; }
      const hits = store.search(query, scope.roots, limit);
      sendJson(res, 200, { hits, provenance: "project-index", projects: scope.roots });
      return;
    }

    if (url.pathname === "/index" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const project = resolveProject(body.projectPath);
      if (!project.ok) { sendJson(res, 400, { error: project.error }); return; }
      const toolName = String(body.toolName || "");
      const entries: Array<Record<string, unknown>> = Array.isArray(body.entries)
        ? (body.entries as Array<Record<string, unknown>>)
        : [];
      // #307: the write is this hook's post-work. The response waits for the
      // follow-up task to end, so a hook that received 200 can rely on the rows
      // being durable, and an upgrade sees the task while it runs.
      // The parent id is whatever the caller could name (dsh passes its own
      // tool-call task); the registry verifies it and records "unknown" instead
      // of a dangling link when the row is not here.
      //
      // A per-entry failure stays fail-open (one bad row must not drop the rest),
      // but the count travels out of the work so the task row ends exit 1 when
      // nothing could be written — a record claiming success over a fully
      // rejected write is the failure this ticket exists to stop.
      const incoming = parseAndValidateHeaders(req);
      const parentTaskId = typeof body.parentTaskId === "string" && body.parentTaskId.trim()
        ? body.parentTaskId.trim()
        : undefined;
      const written = await runPostWork("server.project_index", incoming.sessionId, () => {
        let failed = 0;
        let indexed = 0;
        for (const entry of entries) {
          try {
            const title = String(entry.title || "");
            const entryUrl = String(entry.url || "");
            store.indexEntry({
              projectPath: project.root,
              toolName,
              title,
              url: entryUrl,
              snippet: String(entry.snippet || ""),
              source: String(entry.source || "unknown"),
              contentHash: typeof entry.contentHash === "string" && entry.contentHash.trim()
                ? entry.contentHash
                : createHash("sha256").update(entryUrl + title).digest("hex").slice(0, 16),
            });
            indexed++;
          } catch { failed++; }
        }
        return { indexed, failed };
      }, {
        ...(parentTaskId ? { parentTaskId } : {}),
        // No entries is not a failure (the hook distills nothing to index).
        isFailure: (result) => result.failed > 0 && result.indexed === 0,
      });
      sendJson(res, 200, {
        indexed: written.result.indexed,
        failed: written.result.failed,
        total: entries.length,
        project: project.root,
      });
      return;
    }

    if (url.pathname === "/purge" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const project = resolveProject(body.projectPath);
      if (!project.ok) { sendJson(res, 400, { error: project.error }); return; }
      // #307 scope: purge is a caller-initiated action, not post-work of another
      // request — wrapping it as a follow-up would label a new request as a
      // tail, the exact distinction this ticket makes. It keeps its old
      // synchronous behaviour.
      const deleted = store.purgeProject(project.root);
      sendJson(res, 200, { deleted, project: project.root });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // an oversized body is a client error, not a server fault.
    if (msg.includes("exceeds")) {
      sendJson(res, 413, { error: msg });
      return;
    }
    // A malformed request target is the caller's fault, not a server fault.
    if ((e as NodeJS.ErrnoException)?.code === "ERR_INVALID_URL") {
      sendJson(res, 400, { error: "invalid request URL" });
      return;
    }
    // fail-open.
    sendJson(res, 500, { error: msg });
  }
});

function announce(): void {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : REQUESTED_PORT;
  const bareHost = HOST.includes(":") && !HOST.startsWith("[") ? "[" + HOST + "]" : HOST;
  const url = "http://" + bareHost + ":" + port;
  try {
    writeServerRegistry(url);
  } catch (e) {
    // A failed publication only means hooks fall back to the documented
    // default; the server itself is still reachable at the printed address.
    process.stderr.write("[anysearch] WARN: could not publish the server address: " + (e instanceof Error ? e.message : String(e)) + "\n");
  }
  process.stderr.write("[anysearch] Plugin server listening on " + url + "\n");
  if (RESOLVED_TOKEN.generated) {
    process.stderr.write("[anysearch] generated a 256-bit server token at " + RESOLVED_TOKEN.path + " (set ANS_SERVER_TOKEN to pin it)\n");
  }
}

/**
 * Design: end the row here, not in a `process.on("exit")` handler — that
 * handler would also fire on the drain-timeout exit, which deliberately writes
 * nothing while a unit may be half done (#344).
 */
function failToListen(detail: string): never {
  // A dead stderr must not swallow the end write: that would put back the open
  // row this function exists to close.
  try { process.stderr.write("[anysearch] plugin server could not listen: " + detail + "\n"); } catch { /* dead stderr */ }
  postWork.stop();
  process.exit(1);
}

function bind(port: number, allowFallback: boolean): void {
  const onError = (error: NodeJS.ErrnoException) => {
    server.off("error", onError);
    if (allowFallback && error.code === "EADDRINUSE" && !process.env.ANS_SERVER_PORT) {
      // The documented default port was taken. Bind an ephemeral port and
      // publish the address, so callers read it instead of guessing. The write
      // is guarded because an uncaught throw from this event callback would
      // kill the process with its record still open.
      try { process.stderr.write("[anysearch] port " + port + " is taken; trying an ephemeral port\n"); } catch { /* dead stderr */ }
      bind(0, false);
      return;
    }
    failToListen(error.message);
  };
  server.once("error", onError);
  try {
    server.listen(port, HOST, () => { server.off("error", onError); announce(); });
  } catch (error) {
    // A port the OS refuses before the socket exists (NaN, out of range)
    // throws here instead of emitting 'error': same terminal failure.
    failToListen(error instanceof Error ? error.message : String(error));
  }
}
bind(REQUESTED_PORT, true);

// Graceful shutdown: a stop signal must finish what is already running.
//
// Two things count as in flight — requests being handled (a handler can sit in
// `await readBody` before any task exists) and registered post-work units.
// Only when both settle does the process close its stores. On timeout it exits
// WITHOUT closing them: a unit may be half done (row opened, end not written),
// and closing would drop that write. The open row is then the blocker an
// upgrade reads. Why it is not "to avoid corrupting the file": the store runs
// WAL (crash-safe), and better-sqlite3 is synchronous, so no other JS can slip
// in between a write statement and close(). See shutdown.ts for that reasoning.
const SHUTDOWN_DRAIN_MS = parseDrainMs(process.env.ANS_SHUTDOWN_DRAIN_MS, (line) => {
  try { process.stderr.write(line); } catch { /* dead stderr */ }
});
let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return; // a second signal must not restart the teardown
  shuttingDown = true;
  void runShutdown({
    closeServer: () => new Promise<void>((resolve) => server.close(() => resolve())),
    drainPostWork: (timeoutMs) => postWork.drain(timeoutMs),
    pendingPostWork: () => postWork.pending(),
    closeStores: () => store.close(),
    clearRegistry: () => clearServerRegistry(),
    stopPostWork: () => postWork.stop(),
    exit: (code) => process.exit(code),
    write: (line) => { try { process.stderr.write(line); } catch { /* dead stderr */ } },
    drainMs: SHUTDOWN_DRAIN_MS,
    signal,
  });
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
