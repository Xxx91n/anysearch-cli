/**
 * apps/dsh-plugin mock-context unit tests (exit gate).
 * Exercises the five hook surfaces against a hand-built Cordis-like ctx and a
 * real localhost stand-in for the anysearch server — no dsh process needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apply,
  contextMessage,
  inject,
  name,
  readPkgVersion,
  resolveMcpBaseUrl,
  resolveMcpBearer,
} from '../src/index.js';
import { ANS_TOOL_TIMEOUTS } from '../src/tool-timeouts.js';
import type { Context } from '@deepseek-ai/cordis';
import type { PostToolDecision, PreToolDecision } from '@deepseek-ai/dsh-tools';

type Listener = (...args: never[]) => unknown;

interface MockAgent {
  session: { id: string };
  injected: Array<{ content: Array<{ text?: string }> }>;
  inject(msg: never): void;
}

function mockAgent(id = 'sess-42'): MockAgent {
  return {
    session: { id },
    injected: [],
    inject(msg: never) { this.injected.push(msg as { content: Array<{ text?: string }> }); },
  };
}

interface MockCtx {
  listeners: Map<string, Listener[]>;
  sections: Array<{ name: string; order: number; text: unknown }>;
  contexts: unknown[];
  on(event: string, fn: Listener): void;
  systemPrompt: {
    section(s: { name: string; order: number; text: unknown }): () => void;
    context(c: unknown): () => void;
    variable(n: string, p: unknown): () => void;
  };
  tools: {
    registered: Map<string, Record<string, unknown>>;
    register(d: Record<string, unknown>): () => void;
    get(n: string): Record<string, unknown> | undefined;
  };
}

function mockCtx(): MockCtx {
  const listeners = new Map<string, Listener[]>();
  const sections: MockCtx['sections'] = [];
  const contexts: unknown[] = [];
  return {
    listeners,
    sections,
    contexts,
    on(event, fn) {
      const arr = listeners.get(event) ?? [];
      arr.push(fn);
      listeners.set(event, arr);
    },
    systemPrompt: {
      section(s) { sections.push(s); return () => { }; },
      context(c) { contexts.push(c); return () => { }; },
      variable() { return () => { }; },
    },
    tools: {
      registered: new Map<string, Record<string, unknown>>(),
      register(d) { this.registered.set(d.name as string, d); return () => { this.registered.delete(d.name as string); }; },
      get(n) { return this.registered.get(n); },
    },
  };
}

const allow: () => Promise<PreToolDecision> = async () => ({ kind: 'allow' });
const accept: () => Promise<PostToolDecision> = async () => ({ kind: 'accept' });

/** Spin a localhost stand-in for the anysearch server; returns its URL + the captured request log. */
async function fakeAnsServer(handler: (req: { url: string; body: string; headers: Record<string, string | string[] | undefined> }) => { status: number; body?: unknown; rawBody?: string } | null | Promise<{ status: number; body?: unknown; rawBody?: string } | null>): Promise<{ url: string; srv: Server; reqs: Array<{ url: string; body: string; headers: Record<string, string | string[] | undefined> }> }> {
  const reqs: Array<{ url: string; body: string; headers: Record<string, string | string[] | undefined> }> = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      reqs.push({ url: req.url ?? '', body, headers: req.headers });
      const out = await handler({ url: req.url ?? '', body, headers: req.headers });
      if (out === null) {
        req.socket.destroy();
        return;
      }
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(out.rawBody ?? JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  return { url: 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0), srv, reqs };
}

const tmp = mkdtempSync(join(tmpdir(), 'ans-dsh-test-'));
// The shared hooks resolve a project before they use project-scoped abilities.
// Make the temp workspace a real project, or recall/index would correctly
// report "project identity unknown" and this suite would test the wrong path.
mkdirSync(join(tmp, '.ans'), { recursive: true });
writeFileSync(join(tmp, '.ans', 'config.toml'), '', 'utf8');
const prevCwd = process.cwd();
process.chdir(tmp);
process.env.ANS_SERVER_TOKEN = 'test-token';
test.after(() => { process.chdir(prevCwd); rmSync(tmp, { recursive: true, force: true }); });

function exec(name: string, args: Record<string, unknown>, agent?: MockAgent) {
  return { name, arguments: args, agent, signal: new AbortController().signal };
}

test('exports: stable name + inject service list', () => {
  assert.equal(name, 'anysearch-dsh-plugin');
  assert.deepEqual([...inject].sort(), ['systemPrompt', 'tools']);
});

test('readPkgVersion falls back loudly instead of throwing', () => {
  const original = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    for (const [file, content] of [['empty-package.json', '{}\n'], ['null-package.json', 'null\n']]) {
      const manifest = join(tmp, file);
      writeFileSync(manifest, content);
      assert.equal(readPkgVersion(manifest), '0.0.0', file);
      assert.match(errors.join('\n'), /has no version/, file);
      errors.length = 0;
    }
    assert.equal(readPkgVersion(join(tmp, 'missing-package.json')), '0.0.0');
    assert.match(errors.join('\n'), /cannot read package\.json/);
  } finally {
    console.error = original;
  }
});

test('apply: mounts the hook surfaces + routing-card section', () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  // #307: `tools/result` is deliberately not listened to any more — the index
  // write moved into the awaited post-execute (see the tests below).
  for (const ev of ['agent/created', 'tools/pre-execute', 'tools/post-execute']) {
    assert.ok((ctx.listeners.get(ev) ?? []).length >= 1, 'missing listener for ' + ev);
  }
  assert.equal((ctx.listeners.get('tools/result') ?? []).length, 0,
    'tools/result must not carry a write: the host does not await that notification');
  const sec = ctx.sections.find((s) => s.name === 'anysearch:routing-card');
  assert.ok(sec, 'routing-card section registered');
  assert.match(String(sec!.text), /ans_* prefix|search_web/);
});

test('agent/created: startup injects the routing card as a durable user message', () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const agent = mockAgent();
  const fn = ctx.listeners.get('agent/created')![0] as (p: { agent: unknown; source: string }) => void;
  fn({ agent, source: 'startup' });
  assert.equal(agent.injected.length, 1);
  assert.match(agent.injected[0].content[0].text ?? '', /anysearch plugin active/);
});

test('agent/created: resume/clear/compact do not re-inject the routing card', () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const agent = mockAgent();
  const fn = ctx.listeners.get('agent/created')![0] as (p: { agent: unknown; source: string }) => void;
  for (const source of ['resume', 'clear', 'compact']) fn({ agent, source });
  assert.equal(agent.injected.length, 0);
});

test('tools/pre-execute: non-ans tool passes through untouched', async () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const fn = ctx.listeners.get('tools/pre-execute')![0] as (
    e: unknown, n: () => Promise<PreToolDecision>,
  ) => Promise<PreToolDecision>;
  const out = await fn(exec('read_file', {}), allow);
  assert.equal(out.kind, 'allow');
});

test('tools/pre-execute: denied URL on ans tool returns deny', async () => {
  const { url, srv } = await fakeAnsServer(({ url }) =>
    url.startsWith('/policy')
      ? { status: 200, body: { allow: ['ok.example'], deny: ['bad.example'], policy_version: 'x' } }
      : { status: 404 });
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/pre-execute')![0] as (
      e: unknown, n: () => Promise<PreToolDecision>,
    ) => Promise<PreToolDecision>;
    const out = await fn(exec('ans_search_web', { query: 'see https://bad.example/x' }, mockAgent()), allow);
    assert.equal(out.kind, 'deny');
    if (out.kind === 'deny') assert.match(out.reason, /bad.example|denylist/);
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/pre-execute: unallowlisted URL returns ask', async () => {
  const { url, srv } = await fakeAnsServer(({ url }) =>
    url.startsWith('/policy')
      ? { status: 200, body: { allow: ['ok.example'], deny: [], policy_version: 'x' } }
      : { status: 404 });
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/pre-execute')![0] as (
      e: unknown, n: () => Promise<PreToolDecision>,
    ) => Promise<PreToolDecision>;
    const out = await fn(exec('ans_search_web', { query: 'see https://unknown.example/x' }, mockAgent()), allow);
    assert.equal(out.kind, 'ask');
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/pre-execute: recall hits are injected via agent.inject and the call is allowed', async () => {
  const { url, srv } = await fakeAnsServer(({ url }) =>
    url.startsWith('/recall')
      ? { status: 200, body: { hits: [{ title: 'Prior result', url: 'u', snippet: 'snippet-1' }] } }
      : { status: 404 });
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/pre-execute')![0] as (
      e: unknown, n: () => Promise<PreToolDecision>,
    ) => Promise<PreToolDecision>;
    const agent = mockAgent();
    const out = await fn(exec('ans_search_web', { query: 'anything' }, agent), allow);
    assert.equal(out.kind, 'allow');
    assert.equal(agent.injected.length, 1);
    assert.match(agent.injected[0].content[0].text ?? '', /anysearch preheat|Prior result/);
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/pre-execute: server down fails open to allow', async () => {
  process.env.ANS_SERVER_URL = 'http://127.0.0.1:1'; // dead
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/pre-execute')![0] as (
      e: unknown, n: () => Promise<PreToolDecision>,
    ) => Promise<PreToolDecision>;
    const agent = mockAgent();
    const out = await fn(exec('ans_search_web', { query: 'x' }, agent), allow);
    assert.equal(out.kind, 'allow');
    assert.equal(agent.injected.length, 0);
  } finally { delete process.env.ANS_SERVER_URL; }
});

test('tools/post-execute: non-ans tool passes through', async () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const fn = ctx.listeners.get('tools/post-execute')![0] as (
    e: unknown, r: unknown, n: () => Promise<PostToolDecision>,
  ) => Promise<PostToolDecision>;
  const out = await fn(exec('read_file', {}), { isError: false, content: [] }, accept);
  assert.equal(out.kind, 'accept');
  assert.equal(out.additionalContexts, undefined);
});

test('tools/post-execute: ans result gains a distilled additionalContexts message', async () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const fn = ctx.listeners.get('tools/post-execute')![0] as (
    e: unknown, r: unknown, n: () => Promise<PostToolDecision>,
  ) => Promise<PostToolDecision>;
  const result = {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'T', url: 'u1', snippet: 's', source: 'exa' }] }) }],
  };
  const out = await fn(exec('ans_search_web', { query: 'q' }, mockAgent()), result, accept);
  assert.equal(out.kind, 'accept');
  const msgs = out.additionalContexts ?? [];
  assert.equal(msgs.length, 1);
  const distilled = JSON.parse((msgs[0].content[0] as { text?: string }).text ?? '{}');
  assert.equal(distilled.tool, 'ans_search_web');
  assert.equal(distilled.resultCount, 1);
});

test('tools/post-execute: indexes the successful ans result, awaited (#307)', async () => {
  const { url, srv, reqs } = await fakeAnsServer(({ url }) =>
    url.startsWith('/index') ? { status: 200, body: { ok: true } } : { status: 404 });
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/post-execute')![0] as (
      e: unknown, r: unknown, n: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    const out = await fn(
      exec('ans_search_web', { query: 'q' }, mockAgent()),
      {
        isError: false,
        value: { content: [] },
        content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'T', url: 'u1', snippet: 's', source: 'exa' }] }) }],
      },
      accept,
    );
    assert.equal(out.kind, 'accept');
    assert.ok((out.additionalContexts ?? []).length === 1, 'the distilled summary still travels');
    // No sleep: the request must already be on the wire when the listener
    // resolves — an awaited write is the whole point of #307.
    const idx = reqs.filter((r) => r.url.startsWith('/index'));
    assert.equal(idx.length, 1, 'the index write is part of this call, not a fire-and-forget tail');
    const body = JSON.parse(idx[0].body);
    assert.equal(body.toolName, 'ans_search_web');
    assert.equal(body.entries.length, 1);
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/post-execute: error results and non-ans tools are skipped', async () => {
  const { url, srv, reqs } = await fakeAnsServer(() => ({ status: 200, body: {} }));
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const fn = ctx.listeners.get('tools/post-execute')![0] as (
      e: unknown, r: unknown, n: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    await fn(exec('ans_search_web', {}, mockAgent()), { isError: true, error: { message: 'x' }, content: [] }, accept);
    await fn(exec('read_file', {}, mockAgent()), { isError: false, value: { content: [] }, content: [] }, accept);
    assert.equal(reqs.filter((r) => r.url.startsWith('/index')).length, 0);
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/result: carries no write of its own (#307)', async () => {
  // The listener is gone on purpose. A host does not await `tools/result`, so a
  // write there is a task nobody owns — exactly what the ticket removes.
  const { url, srv, reqs } = await fakeAnsServer(() => ({ status: 200, body: {} }));
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    assert.equal((ctx.listeners.get('tools/result') ?? []).length, 0);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(reqs.filter((r) => r.url.startsWith('/index')).length, 0);
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

test('tools/post-execute (#307): the MCP call task travels as the index write parent', async () => {
  // The MCP server puts the call's task in structuredContent.closeout; the
  // native execute keeps it in the tool VALUE, and the post-execute listener
  // names it when it sends the index write. A host that does not know the id
  // forwards none — and the service records "no link" instead of inventing one.
  //
  // Every MCP tool reports its own task now (#303 for ans_chat, #304 for the
  // other four), so a search call really does carry this block. The fake
  // server still builds it by hand: this pins the TRANSPORT contract — "a
  // task id in the tool value reaches the request body" — not the MCP server's
  // own closeout shape, which apps/mcp tests own.
  const mcp = await fakeMcpServer({
    content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'T', url: 'u1', snippet: 's', source: 'exa' }] }) }],
    isError: false,
    structuredContent: { closeout: { taskId: 'mcp-abc123', kind: 'mcp.ans_chat', state: 'ended', exitCode: 0 } },
  });
  process.env.ANS_MCP_URL = mcp.url;
  const ipc = await fakeAnsServer(({ url }) =>
    url.startsWith('/index') ? { status: 200, body: { ok: true } } : { status: 404 });
  process.env.ANS_SERVER_URL = ipc.url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }>; taskId?: string }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const value = await def!.execute({ query: 'q' }, execCtx(mockAgent('sess-307')));
    assert.equal(value.taskId, 'mcp-abc123', 'the MCP task id rides the tool value');
    const post = ctx.listeners.get('tools/post-execute')![0] as (
      e: unknown, r: unknown, n: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    await post(exec('ans_search_web', { query: 'q' }, mockAgent('sess-307')), { isError: false, value, content: value.content }, accept);
    const idx = ipc.reqs.filter((r) => r.url.startsWith('/index'));
    assert.equal(idx.length, 1);
    const body = JSON.parse(idx[0].body) as { parentTaskId?: string; entries: unknown[] };
    assert.equal(body.parentTaskId, 'mcp-abc123', 'the index write names the call task as its parent');
  } finally {
    mcp.srv.close();
    ipc.srv.close();
    delete process.env.ANS_MCP_URL;
    delete process.env.ANS_SERVER_URL;
  }
});

test('contextMessage: produces a durable user message with plugin provenance', () => {
  const m = contextMessage('hello');
  assert.equal(m.role, 'user');
  assert.equal(m.content[0].type, 'text');
  const src = (m as { source: { kind: string; plugin: string } }).source;
  assert.equal(src.kind, 'anysearch-plugin');
  assert.equal(src.plugin, '@anysearch-cli/dsh-plugin');
});

// ---------------------------------------------------------------------------
// — expected-RED: native ctx.tools registration of the five ans_* tools.
// Pre-T3 every assertion below fails: apply() registers nothing on ctx.tools.
// ---------------------------------------------------------------------------

const ANS_NATIVE_NAMES = ['ans_search_web', 'ans_research_web', 'ans_recall_memory', 'ans_query_knowledge', 'ans_ans_chat'] as const;

/** Minimal ToolRunContext stand-in — the execute bodies read only agent+signal. */
function execCtx(agent?: MockAgent) {
  return { agent, signal: new AbortController().signal };
}

/** localhost stand-in for the ans-mcp HTTP transport: mirrors the stateless JSON-RPC sequence the probe script speaks. */
async function fakeMcpServer(toolResult: Record<string, unknown> | null): Promise<{ url: string; srv: Server; reqs: Array<{ url: string; body: string; headers: Record<string, string | string[] | undefined> }> }> {
  return fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    let rpc: { method?: string; id?: unknown } = {};
    try { rpc = JSON.parse(body); } catch { return { status: 400 }; }
    if (rpc.method === 'initialize') {
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake-ans-mcp', version: '0' } } } };
    }
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') {
      if (toolResult === null) return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'session expired' } } };
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolResult } };
    }
    return { status: 400 };
  });
}

test('apply: registers all five ans_* tools natively on ctx.tools', () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  for (const n of ANS_NATIVE_NAMES) {
    assert.ok(ctx.tools.get(n), 'missing native registration for ' + n);
  }
});

test('native tools: per-tool budgets stay the fixed overrides', () => {
  assert.deepEqual({ ...ANS_TOOL_TIMEOUTS }, {
    search_web: 30_000,
    research_web: 300_000,
    recall_memory: 15_000,
    query_knowledge: 60_000,
    ans_chat: 300_000,
  });
});

test('native tools: parameters projected verbatim from the kernel schema source', () => {
  const ctx = mockCtx();
  apply(ctx as unknown as Context);
  const sw = ctx.tools.get('ans_search_web') as { parameters: Record<string, unknown> } | undefined;
  assert.ok(sw, 'ans_search_web not registered');
  const sp = sw!.parameters as { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown };
  assert.equal(sp.type, 'object');
  assert.ok(sp.properties && 'query' in sp.properties, 'search_web parameters lack query');
  assert.deepEqual(sp.required, ['query']);
  assert.equal(sp.additionalProperties, false);
  const rc = (ctx.tools.get('ans_recall_memory') as { parameters: { properties: Record<string, unknown>; required: string[] } }).parameters;
  assert.deepEqual(rc.required, ['query']);
  assert.ok('limit' in rc.properties);
  const ac = (ctx.tools.get('ans_ans_chat') as { parameters: { properties: Record<string, unknown>; required?: string[] } }).parameters;
  // #260: ans_chat has no unconditional required field any more — the
  // operation=consolidate branch takes no message, so the host schema must not
  // force one. The projection still has to carry the message property itself.
  assert.ok('message' in ac.properties, 'ans_chat parameters lack message');
  assert.ok(!(ac.required ?? []).includes('message'), 'ans_chat must not require message unconditionally');
  assert.ok('operation' in ac.properties && 'memoryIds' in ac.properties, 'ans_chat parameters lack the consolidation fields');
});

test('native execute: MCP tools/call to /mcp carries kernel tool name + propagation trio', async () => {
  const { url, srv, reqs } = await fakeMcpServer({ content: [{ type: 'text', text: '{"results":[{"title":"T","url":"u"}]}' }], isError: false });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ type: string; text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const agent = mockAgent('sess-9');
    const value = await def!.execute({ query: 'q-one' }, execCtx(agent));
    assert.match(value.content[0]?.text ?? '', /results/);
    const initReq = reqs.find((r) => r.body.includes('"initialize"'));
    const callReq = reqs.find((r) => r.body.includes('"tools/call"'));
    assert.ok(initReq, 'no MCP initialize handshake on the wire');
    assert.ok(callReq, 'no tools/call on the wire');
    const init = JSON.parse(initReq.body) as { params: { clientInfo: { version: string } } };
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    assert.equal(init.params.clientInfo.version, pkg.version);
    const call = JSON.parse(callReq.body) as { method: string; params: { name: string; arguments: Record<string, unknown> } };
    assert.equal(call.method, 'tools/call');
    assert.equal(call.params.name, 'search_web');
    assert.deepEqual(call.params.arguments, { query: 'q-one' });
    assert.equal(callReq.headers.authorization, 'Bearer test-token');
    assert.match(String(callReq.headers.traceparent ?? ''), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(callReq.headers['x-anysearch-session-id'], 'sess-9');
    assert.match(String(callReq.headers.accept ?? ''), /text\/event-stream/);
  } finally { srv.close(); delete process.env.ANS_MCP_URL; }
});

test('native execute (#1131): server unreachable returns a clear error, not empty content', async () => {
  process.env.ANS_MCP_URL = 'http://127.0.0.1:1';
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_recall_memory') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_recall_memory not registered');
    await assert.rejects(
      () => def!.execute({ query: 'x' }, execCtx()),
      /ans-mcp unavailable at http:\/\/127\.0\.0\.1:1: MCP initialize handshake failed \(endpoint down\)/,
    );
  } finally { delete process.env.ANS_MCP_URL; }
});

test('native execute: upstream isError materializes as a thrown tool error', async () => {
  const { url, srv } = await fakeMcpServer({ content: [{ type: 'text', text: 'provider blew up' }], isError: true });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /provider blew up/);
  } finally { srv.close(); delete process.env.ANS_MCP_URL; }
});

test('native execute: JSON-RPC session error re-handshakes once then succeeds', async () => {
  // First tools/call answers a session error; the retry after re-handshake succeeds.
  let calls = 0;
  const { url, srv } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'f', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') {
      calls++;
      if (calls === 1) return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'session expired' } } };
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok-after-reinit' }], isError: false } } };
    }
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_query_knowledge') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_query_knowledge not registered');
    const value = await def!.execute({ query: 'kb' }, execCtx());
    assert.equal(value.content[0]?.text, 'ok-after-reinit');
    assert.ok(calls >= 2, 'expected a re-handshake retry, got ' + calls + ' calls');
  } finally { srv.close(); delete process.env.ANS_MCP_URL; }
});

test('hook compatibility: bare ans_* names still hit every hook surface', async () => {
  const { url, srv, reqs } = await fakeAnsServer(({ url }) =>
    url.startsWith('/recall')
      ? { status: 200, body: { hits: [{ title: 'Prior', url: 'u', snippet: 'snip' }] } }
      : { status: 200, body: {} });
  process.env.ANS_SERVER_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const pre = ctx.listeners.get('tools/pre-execute')![0] as (e: unknown, n: () => Promise<PreToolDecision>) => Promise<PreToolDecision>;
    const post = ctx.listeners.get('tools/post-execute')![0] as (e: unknown, r: unknown, n: () => Promise<PostToolDecision>) => Promise<PostToolDecision>;
    const agent = mockAgent();
    const result = { isError: false, value: { content: [] }, content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'T', url: 'u1', snippet: 's', source: 'exa' }] }) }] };
    const out = await pre(exec('ans_search_web', { query: 'x' }, agent), allow);
    assert.equal(out.kind, 'allow');
    assert.ok(agent.injected.length >= 1, 'pre-execute did not engage for bare ans_search_web');
    // #307: the index write happens inside the awaited post-execute now, so it
    // is already on the wire when this resolves.
    const p = await post(exec('ans_search_web', { query: 'q' }, agent), result, accept);
    assert.ok((p.additionalContexts ?? []).length === 1, 'post-execute did not engage for bare ans_search_web');
    assert.equal(reqs.filter((r) => r.url.startsWith('/index')).length, 1, 'post-execute did not index for bare ans_search_web');
  } finally { srv.close(); delete process.env.ANS_SERVER_URL; }
});

// #728: the workspace rides the x-ans-project request header, never the model's
// projectPaths argument. Before this, the host stuffed its own root into
// projectPaths whenever the model left it empty, mixing the transport's
// workspace with the model's cross-project choice in one field.
test('native execute (#728): recall_memory names the workspace in the header, not projectPaths', async () => {
  const mcp = await fakeMcpServer({ content: [{ type: 'text', text: JSON.stringify({ hitsCount: 0 }) }], isError: false });
  process.env.ANS_MCP_URL = mcp.url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_recall_memory') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_recall_memory not registered');
    await def!.execute({ query: 'q' }, execCtx(mockAgent('sess-728')));
    const callReq = mcp.reqs.find((r) => r.body.includes('"tools/call"'));
    assert.ok(callReq, 'no tools/call on the wire');
    const call = JSON.parse(callReq!.body) as { params: { arguments: Record<string, unknown> } };
    assert.ok(!('projectPaths' in call.params.arguments), 'the host must not inject projectPaths');
    assert.equal(decodeURIComponent(String(callReq!.headers['x-ans-project'])), realpathSync(tmp), 'the workspace travels in the x-ans-project header');
  } finally { mcp.srv.close(); delete process.env.ANS_MCP_URL; }
});

test('native execute (#728): a model-supplied projectPaths passes through untouched, header still names the workspace', async () => {
  const mcp = await fakeMcpServer({ content: [{ type: 'text', text: JSON.stringify({ hitsCount: 0 }) }], isError: false });
  process.env.ANS_MCP_URL = mcp.url;
  const other = mkdtempSync(join(tmpdir(), 'ans-dsh-other-'));
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_recall_memory') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_recall_memory not registered');
    await def!.execute({ query: 'q', projectPaths: [other] }, execCtx(mockAgent('sess-728b')));
    const callReq = mcp.reqs.find((r) => r.body.includes('"tools/call"'));
    assert.ok(callReq, 'no tools/call on the wire');
    const call = JSON.parse(callReq!.body) as { params: { arguments: Record<string, unknown> } };
    assert.deepEqual(call.params.arguments.projectPaths, [other], 'the model projectPaths is not overwritten');
    assert.equal(decodeURIComponent(String(callReq!.headers['x-ans-project'])), realpathSync(tmp), 'the header still names the host workspace');
  } finally {
    mcp.srv.close();
    delete process.env.ANS_MCP_URL;
    rmSync(other, { recursive: true, force: true });
  }
});

// #728: a non-ASCII project root must survive the HTTP header. Header values are
// ByteString-only; sending the raw path makes fetch throw, which callServer
// swallows into an empty result. Percent-encoding keeps it ASCII on the wire.
test('native execute (#728): a non-ASCII project root survives the header', async () => {
  const unicode = mkdtempSync(join(tmpdir(), 'ans-dsh-中文-'));
  mkdirSync(join(unicode, '.ans'), { recursive: true });
  writeFileSync(join(unicode, '.ans', 'config.toml'), '', 'utf8');
  const prev = process.cwd();
  process.chdir(unicode);
  const mcp = await fakeMcpServer({ content: [{ type: 'text', text: JSON.stringify({ hitsCount: 0 }) }], isError: false });
  process.env.ANS_MCP_URL = mcp.url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_recall_memory') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_recall_memory not registered');
    await def!.execute({ query: 'q' }, execCtx(mockAgent('sess-728u')));
    const callReq = mcp.reqs.find((r) => r.body.includes('"tools/call"'));
    assert.ok(callReq, 'the call must reach the server, not collapse on a bad header');
    const header = String(callReq!.headers['x-ans-project']);
    assert.match(header, /^[\x20-\x7e]+$/, 'the header value stays ByteString-safe');
    assert.equal(decodeURIComponent(header), realpathSync(unicode));
  } finally {
    process.chdir(prev);
    mcp.srv.close();
    delete process.env.ANS_MCP_URL;
    rmSync(unicode, { recursive: true, force: true });
  }
});

// #728: when the project root is unknown (cwd is not inside a project), the
// call still goes out but carries no workspace header.
test('native execute (#728): an unknown project root sends no header', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'ans-dsh-plain-'));
  const prev = process.cwd();
  process.chdir(plain);
  const mcp = await fakeMcpServer({ content: [{ type: 'text', text: JSON.stringify({ hitsCount: 0 }) }], isError: false });
  process.env.ANS_MCP_URL = mcp.url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_recall_memory') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_recall_memory not registered');
    await def!.execute({ query: 'q' }, execCtx(mockAgent('sess-728n')));
    const callReq = mcp.reqs.find((r) => r.body.includes('"tools/call"'));
    assert.ok(callReq, 'the call still reaches the server');
    assert.ok(!('x-ans-project' in callReq!.headers), 'no workspace header when the root is unknown');
  } finally {
    process.chdir(prev);
    mcp.srv.close();
    delete process.env.ANS_MCP_URL;
    rmSync(plain, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #1131: dsh discovery, token priority, and reconnect behaviour.
// ---------------------------------------------------------------------------

function discoveryRecord(url: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    buildId: null,
    domain: 'default',
    host: hostname(),
    instanceId: 'test-instance',
    ...overrides,
  }) + '\n';
}

function saveEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('resolveMcpBaseUrl (#1131): ANS_MCP_URL > active-domain discovery > default 3001', () => {
  const discovery = join(tmp, 'discovery-base.json');
  const baseEnv = { USERPROFILE: tmp, HOME: tmp, ANS_DOMAIN: 'default', ANS_MCP_SERVER_REGISTRY: discovery };
  writeFileSync(discovery, discoveryRecord('http://127.0.0.1:4567'));
  assert.equal(resolveMcpBaseUrl(baseEnv), 'http://127.0.0.1:4567');
  assert.equal(
    resolveMcpBaseUrl({ ...baseEnv, ANS_MCP_URL: ' http://127.0.0.1:9999/ ' }),
    'http://127.0.0.1:9999',
    'ANS_MCP_URL wins over the discovery file (trimmed, no trailing slash)',
  );

  const home = mkdtempSync(join(tmpdir(), 'ans-dsh-domain-'));
  try {
    mkdirSync(join(home, '.ans'), { recursive: true });
    writeFileSync(join(home, '.ans', 'config.env'), 'ANS_DOMAIN=docs\n');
    writeFileSync(discovery, discoveryRecord('http://127.0.0.1:4568', { domain: 'docs', instanceId: 'docs-live' }));
    const persistedEnv = { USERPROFILE: home, HOME: home, ANS_MCP_SERVER_REGISTRY: discovery };
    assert.equal(resolveMcpBaseUrl(persistedEnv), 'http://127.0.0.1:4568', 'the persisted active domain picks <domain>.json');
    writeFileSync(discovery, discoveryRecord('http://127.0.0.1:4569', { domain: 'default', instanceId: 'default-live' }));
    assert.equal(resolveMcpBaseUrl(persistedEnv), 'http://127.0.0.1:3001', 'a record for another domain is ignored');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  writeFileSync(discovery, discoveryRecord('http://127.0.0.1:4570', { pid: 2147483646 }));
  assert.equal(resolveMcpBaseUrl(baseEnv), 'http://127.0.0.1:3001', 'a dead pid is ignored');
  writeFileSync(discovery, '{not json');
  assert.equal(resolveMcpBaseUrl(baseEnv), 'http://127.0.0.1:3001', 'corrupt discovery falls back to default');
  rmSync(discovery, { force: true });

  assert.throws(() => resolveMcpBaseUrl({ ANS_MCP_URL: 'not a url' }), /not a valid URL/);
  assert.throws(() => resolveMcpBaseUrl({ ANS_MCP_URL: 'ftp://example.com' }), /http\(s\) URL/);
  assert.throws(() => resolveMcpBaseUrl({ ANS_MCP_URL: 'http://example.com' }), /https for non-loopback/);
  assert.throws(() => resolveMcpBaseUrl({ ANS_MCP_URL: 'https://example.com/?a=1' }), /query, fragment or credentials/);
  assert.throws(() => resolveMcpBaseUrl({ ANS_MCP_URL: 'https://user:pass@example.com' }), /query, fragment or credentials/);
  assert.equal(resolveMcpBaseUrl({ ANS_MCP_URL: 'https://example.com/' }), 'https://example.com');
  assert.equal(resolveMcpBaseUrl({ ANS_MCP_URL: 'http://127.0.0.1:9999/base/' }), 'http://127.0.0.1:9999/base');
});

test('resolveMcpBearer (#1131): ANS_MCP_KEY > ANS_SERVER_TOKEN > token file, read-only', () => {
  const home = mkdtempSync(join(tmpdir(), 'ans-dsh-token-'));
  const envBase = { USERPROFILE: home, HOME: home };
  const tokenPath = join(home, '.ans', 'server-token');
  try {
    assert.equal(resolveMcpBearer({ ...envBase, ANS_MCP_KEY: '  mcp-key  ', ANS_SERVER_TOKEN: 'server-token' }), 'mcp-key');
    assert.equal(resolveMcpBearer({ ...envBase, ANS_MCP_KEY: '   ', ANS_SERVER_TOKEN: '  server-token  ' }), 'server-token');
    assert.equal(resolveMcpBearer({ ...envBase, ANS_MCP_KEY: '', ANS_SERVER_TOKEN: '   ' }), '');
    assert.equal(existsSync(tokenPath), false, 'resolving the bearer never creates the token file');

    mkdirSync(join(home, '.ans'), { recursive: true });
    writeFileSync(tokenPath, 'file-token\n', 'utf8');
    assert.equal(resolveMcpBearer(envBase), 'file-token');
    assert.equal(resolveMcpBearer({ ...envBase, ANS_SERVER_TOKEN: 'env-token' }), 'env-token');
    assert.equal(resolveMcpBearer({ ...envBase, ANS_MCP_KEY: 'key-token' }), 'key-token');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('native execute (#1131): a failed handshake is not cached as null', async () => {
  let healthy = false;
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    if (!healthy) return { status: 503, body: { error: 'down' } };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'recovered' }], isError: false } } };
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_query_knowledge') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_query_knowledge not registered');
    await assert.rejects(() => def!.execute({ query: 'kb' }, execCtx()), /MCP initialize handshake failed \(HTTP 503\)/);
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 1);
    healthy = true;
    const value = await def!.execute({ query: 'kb' }, execCtx());
    assert.equal(value.content[0]?.text, 'recovered');
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 2, 'the second call retried the handshake');
  } finally {
    srv.close();
    delete process.env.ANS_MCP_URL;
  }
});

test('native execute (#1131): ANS_MCP_URL is read on every call, not at load time', async () => {
  const a = await fakeMcpServer({ content: [{ type: 'text', text: 'from-a' }], isError: false });
  const b = await fakeMcpServer({ content: [{ type: 'text', text: 'from-b' }], isError: false });
  const saved = saveEnv(['ANS_MCP_URL']);
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    process.env.ANS_MCP_URL = a.url;
    assert.equal((await def!.execute({ query: 'q' }, execCtx())).content[0]?.text, 'from-a');
    process.env.ANS_MCP_URL = b.url;
    assert.equal((await def!.execute({ query: 'q' }, execCtx())).content[0]?.text, 'from-b');
    assert.equal(a.reqs.filter((r) => r.body.includes('"tools/call"')).length, 1);
    assert.equal(b.reqs.filter((r) => r.body.includes('"tools/call"')).length, 1);
  } finally {
    a.srv.close();
    b.srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1131): unset ANS_MCP_URL uses the live discovery record', async () => {
  const mcp = await fakeMcpServer({ content: [{ type: 'text', text: 'discovered' }], isError: false });
  const discovery = join(tmp, 'discovery-live.json');
  writeFileSync(discovery, discoveryRecord(mcp.url));
  const saved = saveEnv(['ANS_MCP_URL', 'ANS_DOMAIN', 'ANS_MCP_SERVER_REGISTRY', 'ANS_MCP_KEY']);
  delete process.env.ANS_MCP_URL;
  delete process.env.ANS_MCP_KEY;
  process.env.ANS_DOMAIN = 'default';
  process.env.ANS_MCP_SERVER_REGISTRY = discovery;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const value = await def!.execute({ query: 'q' }, execCtx());
    assert.equal(value.content[0]?.text, 'discovered');
    assert.equal(mcp.reqs.filter((r) => r.body.includes('"tools/call"')).length, 1);
  } finally {
    mcp.srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1131): transport failure re-reads discovery, re-handshakes once, and never replays the request', async () => {
  // ES2022 libs: no Promise.withResolvers in this package.
  let resolveBReady!: () => void;
  const bReady = new Promise<void>((resolve) => { resolveBReady = resolve; });
  const b = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake-b', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') {
      resolveBReady();
      return { status: 202, body: {} };
    }
    if (rpc.method === 'tools/call') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'from-b' }], isError: false } } };
    return { status: 400 };
  });
  const discovery = join(tmp, 'discovery-transport.json');
  const a = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake-a', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') {
      writeFileSync(discovery, discoveryRecord(b.url));
      return null; // transport failure: drop the connection without a response
    }
    return { status: 400 };
  });
  writeFileSync(discovery, discoveryRecord(a.url));
  const saved = saveEnv(['ANS_MCP_URL', 'ANS_DOMAIN', 'ANS_MCP_SERVER_REGISTRY', 'ANS_MCP_KEY']);
  delete process.env.ANS_MCP_URL;
  delete process.env.ANS_MCP_KEY;
  process.env.ANS_DOMAIN = 'default';
  process.env.ANS_MCP_SERVER_REGISTRY = discovery;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_ans_chat') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_ans_chat not registered');
    await assert.rejects(() => def!.execute({ message: 'do not replay' }, execCtx()), /transport error/);
    assert.equal(a.reqs.filter((r) => r.body.includes('"tools/call"')).length, 1, 'the failed ans_chat request is never replayed');
    await bReady;
    assert.equal(b.reqs.filter((r) => r.body.includes('"initialize"')).length, 1, 'discovery was re-read and the new endpoint handshaken once in the background');
    assert.equal(b.reqs.filter((r) => r.body.includes('"notifications/initialized"')).length, 1);
    assert.equal(b.reqs.filter((r) => r.body.includes('"tools/call"')).length, 0, 'the recovery handshake must not replay the request');

    const value = await def!.execute({ message: 'next call' }, execCtx());
    assert.equal(value.content[0]?.text, 'from-b');
    assert.equal(b.reqs.filter((r) => r.body.includes('"initialize"')).length, 1, 'the refreshed channel is reused');
    assert.equal(b.reqs.filter((r) => r.body.includes('"tools/call"')).length, 1);
  } finally {
    a.srv.close();
    b.srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1132): a stopped daemon returns a clear error and the next call reconnects to the relaunched daemon', async () => {
  const a = await fakeMcpServer({ content: [{ type: 'text', text: 'from-a' }], isError: false });
  const discovery = join(tmp, 'discovery-idle-exit.json');
  writeFileSync(discovery, discoveryRecord(a.url));
  const saved = saveEnv(['ANS_MCP_URL', 'ANS_DOMAIN', 'ANS_MCP_SERVER_REGISTRY', 'ANS_MCP_KEY']);
  delete process.env.ANS_MCP_URL;
  delete process.env.ANS_MCP_KEY;
  process.env.ANS_DOMAIN = 'default';
  process.env.ANS_MCP_SERVER_REGISTRY = discovery;
  let b: Awaited<ReturnType<typeof fakeMcpServer>> | undefined;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    assert.equal((await def!.execute({ query: 'q' }, execCtx())).content[0]?.text, 'from-a');

    // The daemon idle-exits: its listener is gone, so the next call fails with
    // a clear transport error instead of an empty result.
    await new Promise<void>((resolve) => {
      a.srv.close(() => resolve());
      a.srv.closeAllConnections?.();
    });
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /transport error/);

    // A bridge or the operator relaunches it and publishes the new discovery
    // record; the next call re-reads discovery and re-handshakes.
    b = await fakeMcpServer({ content: [{ type: 'text', text: 'from-b' }], isError: false });
    writeFileSync(discovery, discoveryRecord(b.url));
    const value = await def!.execute({ query: 'q' }, execCtx());
    assert.equal(value.content[0]?.text, 'from-b');
  } finally {
    b?.srv.close();
    a.srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1131): an aborted call reports abort and does not re-handshake', async () => {
  const controller = new AbortController();
  let toolCalls = 0;
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') {
      toolCalls++;
      if (toolCalls === 1) {
        controller.abort();
        return null;
      }
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'after-abort' }], isError: false } } };
    }
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    await assert.rejects(
      () => def!.execute({ query: 'q' }, { agent: undefined, signal: controller.signal }),
      /aborted/,
    );
    const value = await def!.execute({ query: 'q' }, execCtx());
    assert.equal(value.content[0]?.text, 'after-abort');
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 1, 'an aborted call must not trigger a recovery handshake');
    assert.equal(reqs.filter((r) => r.body.includes('"tools/call"')).length, 2);
  } finally {
    srv.close();
    delete process.env.ANS_MCP_URL;
  }
});

test('native execute (#1131): auth rejections are reported separately and drop the cached channel', async () => {
  let mode: 'handshake' | 'tools' = 'handshake';
  let toolsAuthorized = false;
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    if (mode === 'handshake') return { status: 401, body: { error: 'unauthorized' } };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') {
      if (!toolsAuthorized) return { status: 403, body: { error: 'forbidden' } };
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'authorized' }], isError: false } } };
    }
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /ans-mcp auth rejected at .*HTTP 401/);
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 1);

    mode = 'tools';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /HTTP 403 \(auth rejected\)/);
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 2, 'the failed handshake was retried by the next call');
    toolsAuthorized = true;
    const value = await def!.execute({ query: 'q' }, execCtx());
    assert.equal(value.content[0]?.text, 'authorized');
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 3, 'the 403 dropped the channel and the next call re-handshook');
  } finally {
    srv.close();
    delete process.env.ANS_MCP_URL;
  }
});

test('native execute (#1131): handshake cache keeps 8 LRU entries', async () => {
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (!url.endsWith('/mcp')) return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } } };
    return { status: 400 };
  });
  const saved = saveEnv(['ANS_MCP_URL']);
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const call = async (path: string): Promise<void> => {
      process.env.ANS_MCP_URL = url + path;
      await def!.execute({ query: 'q' }, execCtx());
    };
    const initCount = (): number => reqs.filter((r) => r.body.includes('"initialize"')).length;

    for (let i = 0; i < 8; i++) await call('/e' + i);
    assert.equal(initCount(), 8);
    await call('/e0');
    assert.equal(initCount(), 8, 'a cached endpoint reuses its handshake and moves to the end');
    await call('/e8');
    assert.equal(initCount(), 9);
    await call('/e0');
    assert.equal(initCount(), 9, 'the touched endpoint survived the eviction');
    await call('/e1');
    assert.equal(initCount(), 10, 'the least recently used endpoint was evicted');
  } finally {
    srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1131): HTTP failures surface their status and keep healthy channels', async () => {
  let initMode: 'ok' | 'malformed' = 'ok';
  let ackStatus = 500;
  let toolsMode: '500' | 'bad-json' | 'scalar-null' | 'scalar-number' | 'ok' = '500';
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') {
      if (initMode === 'malformed') return { status: 200, rawBody: 'not json' };
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    }
    if (rpc.method === 'notifications/initialized') return { status: ackStatus, body: {} };
    if (rpc.method === 'tools/call') {
      if (toolsMode === '500') return { status: 500, body: {} };
      if (toolsMode === 'bad-json') return { status: 200, rawBody: 'not json' };
      if (toolsMode === 'scalar-null') return { status: 200, rawBody: 'null' };
      if (toolsMode === 'scalar-number') return { status: 200, rawBody: '123' };
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'healthy' }], isError: false } } };
    }
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<{ content: Array<{ text?: string }> }> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const initCount = (): number => reqs.filter((r) => r.body.includes('"initialize"')).length;

    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /MCP initialize handshake failed \(HTTP 500\)/);
    ackStatus = 202;
    initMode = 'malformed';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /MCP initialize handshake failed \(malformed response\)/);
    initMode = 'ok';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /tools\/call search_web failed at .*HTTP 500/);
    toolsMode = 'bad-json';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /tools\/call search_web failed at .*malformed response/);
    toolsMode = 'scalar-null';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /tools\/call search_web failed at .*malformed response/);
    toolsMode = 'scalar-number';
    await assert.rejects(() => def!.execute({ query: 'q' }, execCtx()), /tools\/call search_web failed at .*malformed response/);
    toolsMode = 'ok';
    assert.equal((await def!.execute({ query: 'q' }, execCtx())).content[0]?.text, 'healthy');
    assert.equal(initCount(), 3, 'failed handshakes retried on the next call; HTTP tools/call errors kept the channel');
  } finally {
    srv.close();
    delete process.env.ANS_MCP_URL;
  }
});

test('native execute (#1131): non-loopback ANS_MCP_URL requires an explicit env bearer', async () => {
  const saved = saveEnv(['ANS_MCP_URL', 'ANS_MCP_KEY', 'ANS_SERVER_TOKEN']);
  try {
    process.env.ANS_MCP_URL = 'https://example.invalid';
    delete process.env.ANS_MCP_KEY;
    delete process.env.ANS_SERVER_TOKEN;
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    await assert.rejects(
      () => def!.execute({ query: 'q' }, execCtx()),
      /ANS_MCP_KEY or ANS_SERVER_TOKEN is required for a non-loopback MCP endpoint/,
    );
  } finally {
    restoreEnv(saved);
  }
});

test('native execute (#1131): pending handshakes stay bounded by the cache cap', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let initSeen = 0;
  const { url, srv, reqs } = await fakeAnsServer(async ({ url, body }) => {
    if (!url.endsWith('/mcp')) return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string; id?: unknown };
    if (rpc.method === 'initialize') {
      initSeen++;
      if (initSeen >= 9) release();
      await gate;
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } } };
    }
    if (rpc.method === 'notifications/initialized') return { status: 202, body: {} };
    if (rpc.method === 'tools/call') return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } } };
    return { status: 400 };
  });
  const saved = saveEnv(['ANS_MCP_URL']);
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    const initCount = (): number => reqs.filter((r) => r.body.includes('"initialize"')).length;
    const calls: Array<Promise<unknown>> = [];
    for (let i = 0; i < 9; i++) {
      process.env.ANS_MCP_URL = url + '/p' + i;
      calls.push(def!.execute({ query: 'q' }, execCtx()));
    }
    await Promise.all(calls);
    assert.equal(initCount(), 9);
    process.env.ANS_MCP_URL = url + '/p0';
    await def!.execute({ query: 'q' }, execCtx());
    assert.equal(initCount(), 10, 'the oldest pending slot was evicted instead of growing past the cap');
  } finally {
    srv.close();
    restoreEnv(saved);
  }
});

test('native execute (#1131): abort during the handshake stops waiting', async () => {
  const controller = new AbortController();
  const { url, srv, reqs } = await fakeAnsServer(({ url, body }) => {
    if (url !== '/mcp') return { status: 404 };
    const rpc = JSON.parse(body) as { method?: string };
    if (rpc.method === 'initialize') {
      controller.abort();
      return null;
    }
    return { status: 400 };
  });
  process.env.ANS_MCP_URL = url;
  try {
    const ctx = mockCtx();
    apply(ctx as unknown as Context);
    const def = ctx.tools.get('ans_search_web') as { execute(a: unknown, e: unknown): Promise<unknown> } | undefined;
    assert.ok(def, 'ans_search_web not registered');
    await assert.rejects(
      () => def!.execute({ query: 'q' }, { agent: undefined, signal: controller.signal }),
      /aborted/,
    );
    assert.equal(reqs.filter((r) => r.body.includes('"initialize"')).length, 1);
    assert.equal(reqs.filter((r) => r.body.includes('"tools/call"')).length, 0);
  } finally {
    srv.close();
    delete process.env.ANS_MCP_URL;
  }
});
