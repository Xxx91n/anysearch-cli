/**
 * @anysearch-cli/dsh-plugin — DeepSeek Harness host adapter.
 *
 * Thin Cordis bundle: hooks layer + native tool plane . Zero
 * runtime deps; @deepseek-ai/* packages are devDep TYPE-ONLY imports (the
 * compile-time churn alarm — an upstream contract change breaks this build,
 * which is the point). All business logic stays in the anysearch server over
 * HTTP IPC; hooks fail open except the URL policy, and the native tool plane
 * reports an unavailable MCP endpoint as a clear error. anysearch capability
 * is re-used from @anysearch-cli/plugin hook modules bundled into lib/index.js
 * at build time.
 *
 * Five hook surfaces:
 * agent/created → agent.inject() routing card (durable next-step msg; source!=='startup' guard)
 * systemPrompt → 'anysearch:routing-card' section registration
 * tools/pre-execute → URL-policy deny/ask + preheat recall injection
 * tools/post-execute → distilled summary via additionalContexts, and (#307) the
 *   project-index write, awaited by THIS listener (not yet checked on a real
 *   host: a host that does not await the listener would not wait for it)
 * tools/result → unused (a non-awaited notification is no place for a write)
 * Tool plane:
 * ctx.tools.register → five native ans_* tools; execute = MCP tools/call
 * over the ans-mcp HTTP endpoint (endpoint and bearer resolved per call);
 * the MCP task id is carried into the tool value so the index write can name
 * its parent (#307)
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, SessionStartSource } from '@deepseek-ai/dsh-agent';
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm';
import type {
  PostToolDecision,
  PreToolDecision,
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { KernelJsonSchemas, KernelToolDescriptions, KERNEL_TOOL_NAMES, type KernelToolName } from '@anysearch-cli/kernel/tool-json-schemas';
import { ANS_PROJECT_HEADER, encodeProjectHeader } from '@anysearch-cli/kernel/wire-headers';
import { isAnsTool, callServer, unwrapToolResponse, type HookDecision, type HookInput } from '@anysearch-cli/plugin/hooks/core';
import { makePreToolUseDecision } from '@anysearch-cli/plugin/hooks/preheat';
import { makePostToolUseDecision } from '@anysearch-cli/plugin/hooks/distill';
import { DEFAULT_ROUTING_CARD } from '@anysearch-cli/plugin/hooks/routing-card';
import {
  hasExplicitMcpBearer,
  loopbackUrl,
  readMcpBearer,
  readMcpServerRegistry,
  resolveActiveDomain,
} from '@anysearch-cli/plugin/hooks/server-token';
import { resolveHookProject } from '@anysearch-cli/plugin/hooks/project-identity';
import { indexToProject } from '@anysearch-cli/plugin/hooks/index-entries';
import { ANS_TOOL_TIMEOUTS } from './tool-timeouts.js';

/** This package's version, read at runtime so the handshake cannot drift from package.json. */
export function readPkgVersion(manifest: URL | string = new URL('../package.json', import.meta.url)): string {
  try {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as unknown;
    const version = pkg && typeof pkg === 'object' ? (pkg as { version?: unknown }).version : undefined;
    if (typeof version === 'string' && version) return version;
    console.error('[anysearch] dsh plugin: package.json has no version; reporting 0.0.0');
    return '0.0.0';
  } catch (error) {
    // The handshake version is diagnostic only; a missing manifest must not stop the plugin loading.
    console.error('[anysearch] dsh plugin: cannot read package.json (' + (error as Error).message + '); reporting 0.0.0');
    return '0.0.0';
  }
}
const PKG_VERSION = readPkgVersion();

/**
 * anysearch plugin producer kind for injected user messages (0.2.2 contract:
 * MessageSourceMap is merge-extensible — each producer declares its own kind
 * in its own module; there is no shared catch-all 'plugin' kind).
 */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'anysearch-plugin': { kind: 'anysearch-plugin'; plugin: string };
  }
}

/** Stable Cordis plugin name. */
export const name = 'anysearch-dsh-plugin';
/** Services required before apply(): tools pipeline + prompt registry. */
export const inject = ['tools', 'systemPrompt'];

/** The explicit project this dsh process runs in; null when it cannot be told. */
const projectRoot = (): string | null => resolveHookProject(process.cwd(), process.env).root;

/** Hand-rolled UserMessage — a zero-dep plugin cannot import dsh-llm at runtime. */
export function contextMessage(text: string): UserMessage {
  return {
    id: randomUUID() as unknown as MessageId, // type-only dep: brand by cast (MessageId() ctor is runtime)
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'anysearch-plugin', plugin: '@anysearch-cli/dsh-plugin' },
  } as UserMessage;
}

function sessionIdOf(agent: Agent | undefined): string {
  const id = agent?.session?.id;
  return id == null ? '' : String(id);
}

function toolOutputOf(result: Readonly<ToolExecutionResult>): Record<string, unknown> {
  const un = unwrapToolResponse(result.content);
  if (un.kind === 'string') {
    try { return JSON.parse(un.text!) as Record<string, unknown>; }
    catch { return { text: un.text }; }
  }
  if (un.kind === 'object') return un.object!;
  return {};
}

/** Shared PostToolUse HookInput for the post-execute + result surfaces. */
function postHookInput(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): HookInput {
  return {
    event: 'PostToolUse',
    toolName: exec.name,
    toolInput: (exec.arguments ?? {}) as Record<string, unknown>,
    toolOutput: toolOutputOf(result),
    projectPath: projectRoot() ?? '',
    sessionId: sessionIdOf(exec.agent),
  };
}

// -- native ans_* tool plane ------------------------------------
// ctx.tools.register() is consumed with literal ToolDefinitions, NOT
// defineTool(): defineTool is a runtime VALUE in @deepseek-ai/dsh-tools — a
// runtime import violates this package's zero-dep contract (dependencies:{},
// external=node:* builtins only), and bundling it would freeze an upstream
// copy, defeating the compile-time churn alarm. The literal consumes the
// identical ToolRuntime.register contract and keeps KernelJsonSchemas
// VERBATIM — a ParameterSchemaSpec/DSL projection cannot express
// additionalProperties:false / minLength / minimum, so the raw JSON Schema
// object is the zero-loss single-source channel.

interface AnsNativeTool {
  /** Model-facing name inside dsh (bare ans_* name; isAnsTool already matches). */
  readonly dsh: string;
  /** Wire name on the ans-mcp server (kernel key). */
  readonly wire: KernelToolName;
  /** Per-tool IPC budget — retrieval/research/chat far exceed the 5s hook budget. */
  readonly timeoutMs: number;
}

const ANS_NATIVE_TOOLS: readonly AnsNativeTool[] = KERNEL_TOOL_NAMES.map((wire) => ({
  dsh: 'ans_' + wire,
  wire,
  timeoutMs: ANS_TOOL_TIMEOUTS[wire],
}));

/** Default ans-mcp HTTP transport base (POST {base}/mcp); `ans-mcp --transport http` serves it. */
const DEFAULT_MCP_BASE_URL = 'http://127.0.0.1:3001';
const MCP_ACCEPT = 'application/json, text/event-stream';

function validatedMcpBaseUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(label + ' is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(label + ' must be an http(s) URL');
  }
  if (loopbackUrl(raw) === null && parsed.protocol !== 'https:') {
    throw new Error(label + ' must use https for non-loopback endpoints');
  }
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error(label + ' must not contain query, fragment or credentials');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/** Resolve the endpoint per call: ANS_MCP_URL > active domain discovery > 3001. */
export function resolveMcpBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ANS_MCP_URL?.trim();
  if (explicit) return validatedMcpBaseUrl(explicit, 'ANS_MCP_URL');
  const domain = resolveActiveDomain(env).name;
  const record = readMcpServerRegistry(env, domain);
  if (record) return validatedMcpBaseUrl(record.url, 'MCP discovery URL');
  return DEFAULT_MCP_BASE_URL;
}

/** Read-only bearer: ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token. */
export function resolveMcpBearer(env: NodeJS.ProcessEnv = process.env): string {
  return readMcpBearer(env) ?? '';
}

function assertRemoteEndpointAllowed(base: string, env: NodeJS.ProcessEnv = process.env): void {
  if (loopbackUrl(base) !== null) return;
  if (!hasExplicitMcpBearer(env)) {
    throw new Error('ANS_MCP_KEY or ANS_SERVER_TOKEN is required for a non-loopback MCP endpoint: ' + base);
  }
}

let rpcSeq = 0;
interface McpChannel { version: string }
interface ChannelSlot {
  promise: Promise<McpChannel>;
  settled: boolean;
  waiters: number;
  controller: AbortController;
}
/** One MCP initialize/initialized handshake per (base,token); failures are not cached. */
const channels = new Map<string, ChannelSlot>();
const MAX_CHANNELS = 8;

function channelKey(base: string, token: string): string {
  return JSON.stringify([base, token]);
}

function handshakeUnavailable(base: string, status: number | undefined, malformed: boolean): Error {
  let reason = 'endpoint down';
  if (malformed) reason = 'malformed response';
  else if (status !== undefined) reason = 'HTTP ' + status;
  return new Error('ans-mcp unavailable at ' + base + ': MCP initialize handshake failed (' + reason + ')');
}

async function mcpHandshake(base: string, token: string, signal: AbortSignal): Promise<McpChannel> {
  if (signal.aborted) throw new Error('ans-mcp handshake aborted');
  let status: number | undefined;
  let malformed = false;
  const init = await callServer(base + '/mcp', token, {
    jsonrpc: '2.0', id: ++rpcSeq, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'anysearch-dsh-plugin', version: PKG_VERSION } },
  }, {
    headers: { Accept: MCP_ACCEPT },
    timeoutMs: 15_000,
    signal,
    onHttpStatus: (code) => { status = code; },
    onMalformedBody: () => { malformed = true; },
  });
  if (signal.aborted) throw new Error('ans-mcp handshake aborted');
  if (status === 401 || status === 403) throw new Error('ans-mcp auth rejected at ' + base + ' (HTTP ' + status + ')');
  const negotiated = (init?.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  if (typeof negotiated !== 'string' || negotiated.length === 0) throw handshakeUnavailable(base, status, malformed);
  status = undefined;
  malformed = false;
  const ack = await callServer(base + '/mcp', token, {
    jsonrpc: '2.0', method: 'notifications/initialized',
  }, {
    headers: { Accept: MCP_ACCEPT, 'MCP-Protocol-Version': negotiated },
    timeoutMs: 15_000,
    signal,
    onHttpStatus: (code) => { status = code; },
    onMalformedBody: () => { malformed = true; },
  });
  if (signal.aborted) throw new Error('ans-mcp handshake aborted');
  if (status === 401 || status === 403) throw new Error('ans-mcp auth rejected at ' + base + ' (HTTP ' + status + ')');
  if (ack === null) throw handshakeUnavailable(base, status, malformed);
  return { version: negotiated };
}

function mcpChannel(base: string, token: string): ChannelSlot {
  const key = channelKey(base, token);
  const existing = channels.get(key);
  if (existing) {
    channels.delete(key);
    channels.set(key, existing);
    return existing;
  }
  // Failed handshakes are not cached so the next call retries.
  const slot = { settled: false, waiters: 0, controller: new AbortController() } as ChannelSlot;
  slot.promise = mcpHandshake(base, token, slot.controller.signal).then(
    (ch) => {
      slot.settled = true;
      return ch;
    },
    (error) => {
      slot.settled = true;
      if (channels.get(key) === slot) channels.delete(key);
      throw error;
    },
  );
  slot.promise.catch(() => {});
  channels.set(key, slot);
  if (channels.size > MAX_CHANNELS) {
    for (const settled of [true, false]) {
      for (const [staleKey, staleSlot] of channels) {
        if (staleKey === key || staleSlot.settled !== settled) continue;
        channels.delete(staleKey);
        if (staleSlot.waiters === 0) staleSlot.controller.abort();
        if (channels.size <= MAX_CHANNELS) break;
      }
      if (channels.size <= MAX_CHANNELS) break;
    }
  }
  return slot;
}

async function awaitMcpChannel(base: string, token: string, signal: AbortSignal, wire: KernelToolName): Promise<McpChannel> {
  const key = channelKey(base, token);
  const slot = mcpChannel(base, token);
  slot.waiters++;
  try {
    return await waitWithAbort(slot.promise, signal, wire);
  } finally {
    slot.waiters--;
    if (signal.aborted && slot.waiters === 0 && !slot.settled) {
      slot.controller.abort();
      if (channels.get(key) === slot) channels.delete(key);
    }
  }
}

/** Refresh discovery and the handshake in the background for the next call; the failed request is not replayed. */
function rehandshakeAfterTransportFailure(): void {
  try {
    const base = resolveMcpBaseUrl();
    assertRemoteEndpointAllowed(base);
    const token = resolveMcpBearer();
    channels.delete(channelKey(base, token));
    void mcpChannel(base, token).promise.catch(() => {});
  } catch {
    /* reported by the next call */
  }
}

function abortError(wire: KernelToolName): Error {
  return new Error('ans-mcp tools/call ' + wire + ' aborted');
}

// ES2022 libs: no Promise.withResolvers in this package.
function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal, wire: KernelToolName): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(wire));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(wire));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

interface AnsToolResult { content: ContentBlock[]; taskId?: string }

/**
 * Run one MCP tools/call. Upstream errors throw; an unavailable endpoint or
 * transport failure throws a clear error instead of an empty result. Transport
 * failures refresh the handshake for the next call without replaying the failed
 * request (ans_chat has side effects).
 *
 * The MCP task id from `structuredContent.closeout` rides the tool value so
 * the post-execute index write can name its parent without changing the
 * model-facing content.
 */
async function callAnsToolOnce(wire: KernelToolName, args: Record<string, unknown>, root: string | null, exec: ToolRunContext, timeoutMs: number, allowSessionRetry: true): Promise<AnsToolResult | null>;
async function callAnsToolOnce(wire: KernelToolName, args: Record<string, unknown>, root: string | null, exec: ToolRunContext, timeoutMs: number, allowSessionRetry: false): Promise<AnsToolResult>;
async function callAnsToolOnce(wire: KernelToolName, args: Record<string, unknown>, root: string | null, exec: ToolRunContext, timeoutMs: number, allowSessionRetry: boolean): Promise<AnsToolResult | null> {
  if (exec.signal.aborted) throw abortError(wire);
  const base = resolveMcpBaseUrl();
  assertRemoteEndpointAllowed(base);
  const token = resolveMcpBearer();
  const key = channelKey(base, token);
  const ch = await awaitMcpChannel(base, token, exec.signal, wire);
  if (exec.signal.aborted) throw abortError(wire);
  let httpStatus: number | undefined;
  let malformed = false;
  const resp = await callServer(base + '/mcp', token, {
    jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call',
    params: { name: wire, arguments: args },
  }, {
    sessionId: sessionIdOf(exec.agent),
    headers: {
      Accept: MCP_ACCEPT,
      'MCP-Protocol-Version': ch.version,
      // Percent-encode: HTTP header values are ByteString-only, so a raw
      // non-ASCII project root would make fetch throw and collapse the call.
      ...(root === null ? {} : { [ANS_PROJECT_HEADER]: encodeProjectHeader(root) }),
    },
    timeoutMs,
    signal: exec.signal,
    onHttpStatus: (status) => { httpStatus = status; },
    onMalformedBody: () => { malformed = true; },
  });
  if (exec.signal.aborted) throw abortError(wire);
  if (resp === null) {
    if (httpStatus === 401 || httpStatus === 403) {
      channels.delete(key);
      throw new Error('ans-mcp tools/call ' + wire + ' failed at ' + base + ': HTTP ' + httpStatus + ' (auth rejected)');
    }
    if (malformed) {
      throw new Error('ans-mcp tools/call ' + wire + ' failed at ' + base + ': malformed response');
    }
    if (httpStatus !== undefined) {
      throw new Error('ans-mcp tools/call ' + wire + ' failed at ' + base + ': HTTP ' + httpStatus);
    }
    // Refresh the handshake in the background for the next call, not this request.
    channels.delete(key);
    rehandshakeAfterTransportFailure();
    throw new Error('ans-mcp tools/call ' + wire + ' failed at ' + base + ': transport error');
  }
  const rpcError = resp.error as { code?: number; message?: string } | undefined;
  if (rpcError) {
    // session/not-initialized errors re-handshake once; other RPC errors surface.
    if ((rpcError.code === -32001 || rpcError.code === -32600) && allowSessionRetry) {
      channels.delete(key);
      return null;
    }
    throw new Error('ans-mcp tools/call ' + wire + ': ' + (rpcError.message ?? 'rpc error'));
  }
  const result = resp.result as { content?: ContentBlock[]; isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
  if (result?.isError) {
    const text = (result.content ?? []).map((b) => (b as { text?: string }).text ?? '').filter(Boolean).join('\n');
    throw new Error(text || 'ans tool ' + wire + ' failed upstream');
  }
  // Keep the task id in the tool value so post-execute can name its parent.
  const taskId = (result?.structuredContent?.closeout as { taskId?: unknown } | undefined)?.taskId;
  return {
    content: result?.content ?? [],
    ...(typeof taskId === 'string' && taskId.length > 0 ? { taskId } : {}),
  };
}

async function callAnsTool(wire: KernelToolName, args: Record<string, unknown>, exec: ToolRunContext, timeoutMs: number): Promise<AnsToolResult> {
  // The host's workspace rides the x-ans-project header, percent-encoded; when
  // the project root is unknown (null) no header is sent. A projectPaths the
  // model chose itself is sent through untouched.
  const root = projectRoot();
  const first = await callAnsToolOnce(wire, args, root, exec, timeoutMs, true);
  if (first !== null) return first;
  return callAnsToolOnce(wire, args, root, exec, timeoutMs, false);
}

export function apply(ctx: Context): void {
  // -- surface 5: native ans_* tool registrations ---------------
  // description+parameters come from the kernel single-source module verbatim
  // (KernelToolDescriptions + KernelJsonSchemas); execute is transport only.
  for (const t of ANS_NATIVE_TOOLS) {
    const definition: ToolDefinition = {
      name: t.dsh,
      description: KernelToolDescriptions[t.wire],
      parameters: KernelJsonSchemas[t.wire],
      output: {
        schema: { type: 'object', properties: { content: { type: 'array' } }, required: ['content'], additionalProperties: true },
        render: (_args, value) => ((value as unknown as { content: ContentBlock[] }).content),
      },
      execute: (args, exec) => callAnsTool(t.wire, (args ?? {}) as Record<string, unknown>, exec, t.timeoutMs),
    };
    ctx.tools.register(definition);
  }

  // -- surface 2: system-prompt section (renders in every request) ----------
  ctx.systemPrompt.section({
    name: 'anysearch:routing-card',
    order: 10300,
    text: DEFAULT_ROUTING_CARD,
  });

  // -- surface 1: agent/created → durable next-step routing card ----------
  // agent/created also fires on resume/clear/compact (SessionStartSource); the
  // routing card is durable, so only 'startup' may inject — other sources would
  // duplicate the card into the session.
  ctx.on('agent/created', ({ agent, source }: { agent: Agent; source: SessionStartSource }): undefined => {
    if (source === 'startup') {
      try { agent.inject(contextMessage(DEFAULT_ROUTING_CARD)); } catch { /* fail-open */ }
    }
    return undefined;
  });

  // -- surface 3: pre-execute — URL policy gate + preheat recall (recall leg awaited by design: the deny gate must block per fail-closed contract, and awaiting lands preheat durable before the gated call completes; bounded by IPC timeouts) ---
  ctx.on('tools/pre-execute', async (
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>,
  ): Promise<PreToolDecision> => {
    if (!isAnsTool(exec.name)) return next();
    let decision: HookDecision;
    try {
      decision = await makePreToolUseDecision({
        event: 'PreToolUse',
        toolName: exec.name,
        toolInput: (exec.arguments ?? {}) as Record<string, unknown>,
        projectPath: projectRoot() ?? '',
        sessionId: sessionIdOf(exec.agent),
      });
    } catch {
      return next(); // fail-open
    }
    if (decision.permission === 'deny') {
      return { kind: 'deny', reason: decision.permissionReason ?? 'denied by anysearch URL policy' };
    }
    if (decision.permission === 'ask') {
      return { kind: 'ask', ...(decision.permissionReason ? { reason: decision.permissionReason } : {}) };
    }
    if (decision.additionalContext) {
      try { exec.agent?.inject(contextMessage(decision.additionalContext)); } catch { /* fail-open */ }
    }
    return next();
  });

  // -- surface 4: post-execute — distilled summary for the next request ------
  // #307: the project-index write belongs to the SAME call as the distilled
  // summary. Before this ticket it ran on `tools/result` as fire-and-forget,
  // which the host never awaits: the agent loop had already moved on, and the
  // write could still be in flight (or be dropped when the process exited)
  // while the anysearch service recorded nothing for it. Running it here means
  // THIS listener waits for it; whether the host waits for the listener is the
  // host's contract and was not re-measured on a real dsh host here. The
  // follow-up task it starts names the MCP call's own task as its parent
  // whenever the id came back.
  // It stays excluded from `isError` results: an error outcome has nothing
  // indexable, and the index write is not a correction of the error.
  // The tool VALUE is passed through untouched — dsh validates it against the
  // declared output schema and the model reads `content`, so this wrapper
  // changes none of it.
  ctx.on('tools/post-execute', async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    if (!isAnsTool(exec.name)) return next();
    const downstream = await next();
    // `next()` is the only place a listener's own failure is contained; a throw
    // here would fail the tool. Every step below is guarded for that reason.
    try {
      const d = makePostToolUseDecision(postHookInput(exec, result));
      if (!result.isError && d.indexEntries && d.indexEntries.length > 0) {
        const valueTask = (result.value as { taskId?: unknown } | undefined)?.taskId;
        const parentTaskId = typeof valueTask === 'string' && valueTask.length > 0 ? valueTask : undefined;
        // Awaited on purpose: this is the call's post-work, not a new request.
        // The 2s ceiling is scoped to THIS caller — the write rides inside the
        // host's tool call, so it must not turn into a 5s tail. It is not a
        // change to how the other adapters' hook processes budget their IPC.
        await indexToProject(projectRoot(), exec.name, d.indexEntries, sessionIdOf(exec.agent), {
          ...(parentTaskId ? { parentTaskId } : {}),
          timeoutMs: 2000,
        }).catch(() => { /* fail-open: indexing never fails the tool */ });
      }
      if (!d.distilledOutput) return downstream;
      const injected = contextMessage(d.distilledOutput);
      return {
        ...downstream,
        additionalContexts: [...(downstream.additionalContexts ?? []), injected],
      };
    } catch {
      return downstream; // fail-open
    }
  });

  // -- surface 4b: tools/result — no write here (see surface 4) ------------
  // The index write moved into the awaited post-execute above (#307). The
  // listener is gone rather than kept empty: `tools/result` is a notification
  // the host does NOT await, so writing there is exactly the "task with no
  // owner" shape this ticket removes. The dsh integration doc's surface table
  // says where the write lives now.
}
