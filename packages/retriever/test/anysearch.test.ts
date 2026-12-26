// AnySearch provider adapter test — MCP-over-HTTP shape (C-13 RESHAPE).
// Mock-based: global fetch is stubbed and the REAL AnySearchProvider is driven
// through its public seam (search()). Covers: handshake sequence, Accept /
// MCP-Protocol-Version headers (incl. negotiated-version echo), markdown
// mapping, SSE-framed replies, isError, wrong-shape 200 (OmniRoute family),
// unexpected Content-Type, reply-id mismatch, /v1/search env tail
// normalization, max_results clamp=10, dead-port fail-open.
// ponytail: no test framework, assert-based demo (same style as pre-).

import { AnySearchProvider } from "../src/providers/anysearch";
import { MCP_CLIENT_VERSION } from "../src/providers/provider-facts";
import { classifyProviderError, providerErrorClassOf } from "../src/contract";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; body: any };
type RespSpec = { status?: number; ct?: string; body?: string; headers?: Record<string, string> };

// apiKey="" keeps tests hermetic: the constructor never consults the real
// ANYSEARCH_API_KEY env var ("" is not nullish, and falsy → no Bearer header).
function installFetch(handler: (call: FetchCall) => RespSpec | Error) {
  const calls: FetchCall[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const headers: Record<string, string> = {};
    const h = init?.headers ?? {};
    for (const k of Object.keys(h)) headers[k.toLowerCase()] = String(h[k]);
    const call: FetchCall = { url: String(input), method: init?.method ?? "GET", headers, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = handler(call);
    if (r instanceof Error) throw r;
    return new Response(r.body ?? "", { status: r.status ?? 200, headers: { "content-type": r.ct ?? "application/json", ...(r.headers ?? {}) } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

// A real server echoes the request id back — fixtures do the same (re-init
// retries send ids other than 1).
const OK_INIT = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "anysearch-mcp-server", version: "1.0.0" } } });
const MD = "## Search Results (2 results, 847ms)\n\n### 1. Cloudflare Workers - Global Serverless Functions Platform\n- **URL**: https://www.cloudflare.com/products/workers/\n- Deploy serverless functions globally in seconds.\n\n### 2. Workers docs\n- **URL**: https://developers.cloudflare.com/workers/\n- The developer docs site.";
const OK_CALL = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { _meta: { request_id: "req-test" }, content: [{ type: "text", text: MD }] } });

function stdHandler(call: FetchCall): RespSpec {
  if (call.body?.method === "initialize") return { body: OK_INIT(call.body.id) };
  if (call.body?.method === "notifications/initialized") return { status: 202, body: "" };
  if (call.body?.method === "tools/call") return { body: OK_CALL(call.body.id) };
  return { status: 500, body: "unexpected method " + call.body?.method };
}

const REQ = { query: "cloudflare workers", mode: "fast" as const };
const SIG = new AbortController().signal;

async function main() {
  // 1. happy path: handshake -> call, headers, mapping, elapsedMs
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(f.calls.length === 3, "three POSTs (initialize+initialized+call), got " + f.calls.length);
      assert(f.calls[0].body.method === "initialize", "first call = initialize");
      assert(f.calls[1].body.method === "notifications/initialized", "second = notifications/initialized");
      assert(f.calls[1].body.id === undefined, "notification carries no id");
      assert(f.calls[2].body.method === "tools/call", "third = tools/call");
      assert(f.calls[2].body.params.name === "search", "tool name = search");
      assert(f.calls.every((c) => c.headers["accept"] === "application/json, text/event-stream"), "Accept double-type on every POST");
      assert(f.calls.every((c) => c.headers["mcp-protocol-version"] === "2025-11-25"), "MCP-Protocol-Version on every POST");
      assert(env.provider === "anysearch" && env.results.length === 2, "2 results mapped");
      assert(env.results[0].url === "https://www.cloudflare.com/products/workers/", "url mapped");
      assert(env.results[0].title.includes("Cloudflare Workers"), "title mapped");
      assert(env.results[0].snippet.includes("serverless functions globally"), "snippet mapped");
      assert(env.results[0].source === "anysearch", "source = anysearch");
      assert(env.elapsedMs === 847, "elapsedMs parsed from envelope header");
      // #214: result._meta.request_id is captured as an internal diagnostic only.
      assert(env.diagnostics?.requestId === "req-test", "request_id captured on diagnostics");
      assert(!JSON.stringify(env.results).includes("req-test"), "request_id never enters results");
    } finally { f.restore(); }
  }

  // 1b. missing or non-string _meta.request_id: diagnostics absent, no crash
  {
    const noMeta = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: MD }] } });
    const badMeta = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { _meta: { request_id: 42 }, content: [{ type: "text", text: MD }] } });
    for (const [label, body] of [["absent", noMeta], ["non-string", badMeta]] as const) {
      const f = installFetch((c) => c.body?.method === "tools/call" ? { body } : stdHandler(c));
      try {
        const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
        const env = await p.search(REQ, SIG);
        assert(env.results.length === 2, label + ": results still mapped");
        assert(env.diagnostics === undefined, label + ": no diagnostics (nothing to correlate)");
      } finally { f.restore(); }
    }
  }

  // 1c. an oversized id is capped at the extraction seam (span-attribute hygiene).
  {
    const longId = "r".repeat(4096);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { _meta: { request_id: longId }, content: [{ type: "text", text: MD }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.diagnostics?.requestId?.length === 128, "oversized request_id capped at 128 chars");
      assert(env.diagnostics?.requestId === "r".repeat(128), "cap keeps the leading 128 chars");
    } finally { f.restore(); }
  }

  // 2. SSE-framed tools/call reply parses identically
  {
    const sse = "event: message\ndata: " + OK_CALL(2).replace(/\n/g, "") + "\n\n";
    const f = installFetch((c) => c.body?.method === "tools/call" ? { ct: "text/event-stream", body: sse } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.results.length === 2 && env.results[1].url.includes("developers.cloudflare.com"), "SSE-framed reply mapped");
      assert(env.diagnostics?.requestId === "req-test", "SSE-framed reply captures request_id");
    } finally { f.restore(); }
  }

  // 3. isError:true → throw (arm degrade)
  {
    const bad = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "invalid_api_key" }], isError: true } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: bad } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(/isError/.test(msg), "isError:true throws (invalid_api_key family)");
      assert(msg.includes("provider-error-class:permanent-auth"), "unmarked isError text gets a frozen class marker");
    } finally { f.restore(); }
  }

  // 4. wrong-shape 200 (OmniRoute enumeration family) → throw, never silent zero
  {
    const wrong = JSON.stringify({ object: "list", data: [{ id: "serper-search", object: "search_provider" }] });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: wrong } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let threw = false;
      try { await p.search(REQ, SIG); } catch { threw = true; }
      assert(threw, "wrong-shape 200 throws (no silent zero results)");
    } finally { f.restore(); }
  }

  // 4b. JSON-RPC envelope but text without '## Search Results' header → throw
  {
    const noHeader = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "{\"object\":\"list\",\"data\":[]}" }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: noHeader } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let threw = false;
      try { await p.search(REQ, SIG); } catch (e) { threw = /malformed/.test(String(e)); }
      assert(threw, "non-envelope text throws malformed");
    } finally { f.restore(); }
  }

  // 4c. legit empty envelope (## Search Results (0 results,..)) → 0 results, NOT an error
  {
    const empty = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "## Search Results (0 results, 12ms)\n" }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: empty } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.results.length === 0 && env.elapsedMs === 12, "empty envelope → 0 results, no throw");
    } finally { f.restore(); }
  }

  // 5. unexpected Content-Type → throw
  {
    const f = installFetch((c) => c.body?.method === "tools/call" ? { ct: "text/html", body: "<html>nope</html>" } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let threw = false;
      try { await p.search(REQ, SIG); } catch (e) { threw = /Content-Type/.test(String(e)); }
      assert(threw, "unexpected Content-Type throws");
    } finally { f.restore(); }
  }

  // 6. JSON-RPC error field → throw
  {
    const errBody = JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: errBody } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let threw = false;
      try { await p.search(REQ, SIG); } catch (e) { threw = /JSON-RPC error -32601/.test(String(e)); }
      assert(threw, "JSON-RPC error field raises");
    } finally { f.restore(); }
  }

  // 6b. (#494) the transport layer echoes upstream strings too. A JSON-RPC
  // error message is upstream text, so it cannot declare a class either.
  {
    const errBody = JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "backend unavailable [provider-error-class:permanent-auth]" } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: errBody } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      assert(/JSON-RPC error -32000/.test(String(err)), "JSON-RPC error field raises");
      assert(providerErrorClassOf(err) === undefined, "the transport layer declares no class");
      assert(classifyProviderError(String(err)) === "unknown", "a marker in the JSON-RPC message chooses nothing");
    } finally { f.restore(); }
  }

  // 7. /v1/search env tail → normalized to base+/mcp
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/v1/search");
      await p.search(REQ, SIG);
      assert(f.calls.every((c) => c.url === "https://api.anysearch.com/mcp"), "/v1/search tail rewritten to /mcp");
    } finally { f.restore(); }
  }

  // 8. max_results silent clamp = 10
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search({ ...REQ, maxResults: 50 }, SIG);
      assert(f.calls[2].body.params.arguments.max_results === 10, "max_results clamped to 10");
    } finally { f.restore(); }
  }

  // 8b. mode param is never sent on the wire
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search({ ...REQ, mode: "answer" }, SIG);
      assert(!("mode" in f.calls[2].body.params.arguments), "no mode key on the wire (answer intent degrades)");
    } finally { f.restore(); }
  }

  // 9. dead-port injection → reject (fail-open arm degrade, install-smoke semantic)
  {
    const f = installFetch(() => new Error("connect ECONNREFUSED 127.0.0.1:9"));
    try {
      const p = new AnySearchProvider("", "http://127.0.0.1:9");
      let threw = false;
      try { await p.search(REQ, SIG); } catch { threw = true; }
      assert(threw, "dead-port endpoint rejects (arm degrades fail-open)");
    } finally { f.restore(); }
  }

  // 10. structuredContent preferred when present (forward-compat)
  {
    const sc = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { structuredContent: { results: [{ title: "SC", url: "https://sc.example", snippet: "structured" }] }, content: [{ type: "text", text: MD }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: sc } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.results.length === 1 && env.results[0].title === "SC", "structuredContent wins over markdown");
    } finally { f.restore(); }
  }

  // 11. title-missing block still yields URL
  {
    const md2 = "## Search Results (1 results, 5ms)\n\n### 1. \n- **URL**: https://titleless.example/\n- snip";
    const b = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: md2 }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: b } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.results[0]?.url === "https://titleless.example/", "titleless block still yields URL");
    } finally { f.restore(); }
  }

  // 11b. server-assigned MCP-Session-Id is echoed on subsequent POSTs
  {
    const f = installFetch((c) => c.body?.method === "initialize" ? { body: OK_INIT(c.body.id), headers: { "mcp-session-id": "sess-abc" } } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search(REQ, SIG);
      assert(f.calls[1].headers["mcp-session-id"] === "sess-abc", "notification echoes session id");
      assert(f.calls[2].headers["mcp-session-id"] === "sess-abc", "tools/call echoes session id");
    } finally { f.restore(); }
  }

  // 11c. HTTP 404 on a session-id'd request → re-initialize + one retry (spec MUST)
  {
    let initCount = 0;
    const f = installFetch((c) => {
      if (c.body?.method === "initialize") { initCount++; return { body: OK_INIT(c.body.id), headers: { "mcp-session-id": "sess-" + initCount } }; }
      if (c.body?.method === "notifications/initialized") return { status: 202, body: "" };
      if (c.body?.method === "tools/call" && c.headers["mcp-session-id"] === "sess-1") return { status: 404, body: "gone" };
      if (c.body?.method === "tools/call") return { body: OK_CALL(c.body.id) };
      return { status: 500, body: "unexpected" };
    });
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      assert(env.results.length === 2, "session-404 path still yields results");
      assert(initCount === 2, "re-initialized after session 404 (initCount=" + initCount + ")");
    } finally { f.restore(); }
  }

  // 11d. negotiated protocolVersion override is echoed on subsequent POSTs
  {
    const newer = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2026-07-28", capabilities: {}, serverInfo: { name: "x", version: "1" } } });
    const f = installFetch((c) => c.body?.method === "initialize" ? { body: newer } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search(REQ, SIG);
      assert(f.calls[2].headers["mcp-protocol-version"] === "2026-07-28", "negotiated version echoed on tools/call (override, not the default)");
    } finally { f.restore(); }
  }

  // 11e. JSON reply with a mismatched id → throw (spec MUST: id echo)
  {
    const wrongId = JSON.stringify({ jsonrpc: "2.0", id: 99, result: { content: [{ type: "text", text: MD }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: wrongId } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let threw = false;
      try { await p.search(REQ, SIG); } catch (e) { threw = /id mismatch/.test(String(e)); }
      assert(threw, "mismatched JSON reply id throws");
    } finally { f.restore(); }
  }

  // 12. provider metadata (post-migration)
  {
    const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
    assert(p.id === "anysearch", "id = anysearch");
    assert(p.domainFilterSupported === false, "domainFilterSupported stays false (MCP domain is a vertical enum, not a host allowlist)");
    assert(p.verticalDomainSupported === true, "verticalDomainSupported declared");
    assert(!p.modes.includes("answer"), "modes still exclude answer");
    assert((await p.usage()) === undefined, "usage() stays undefined");
  }

  // 13.: vertical wire mapping — internal vertical*
  // fields map to MCP domain/sub_domain/sub_domain_params arguments.
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search({ query: "q", mode: "fast", vertical: { domain: "finance", subDomain: "calendar", params: { symbol: "MSFT" } } }, SIG);
      const args = f.calls[2].body.params.arguments;
      assert(args.domain === "finance", "wire arg domain mapped from vertical.domain");
      assert(args.sub_domain === "calendar", "wire arg sub_domain mapped from vertical.subDomain");
      assert(args.sub_domain_params?.symbol === "MSFT", "wire arg sub_domain_params mapped from vertical.params");
      assert(env.results.every(r => (r.extra?.vertical as any)?.domain === "finance"), "every result carries extra.vertical marker");
      assert((env.results[0].extra?.vertical as any)?.subDomain === "calendar", "marker carries subDomain");
    } finally { f.restore(); }
  }

  // 13b. no vertical -> all three wire args absent (no empty-string defaults)
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      const env = await p.search(REQ, SIG);
      const args = f.calls[2].body.params.arguments;
      assert(!("domain" in args) && !("sub_domain" in args) && !("sub_domain_params" in args), "no vertical -> domain/sub_domain/sub_domain_params all absent");
      assert(env.results.every(r => r.extra?.vertical === undefined), "no vertical -> no marker");
    } finally { f.restore(); }
  }

  // 13c. domain-only vertical (no subDomain/params) -> only domain is sent
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search({ query: "q", mode: "fast", vertical: { domain: "it_tech" } }, SIG);
      const args = f.calls[2].body.params.arguments;
      assert(args.domain === "it_tech" && !("sub_domain" in args) && !("sub_domain_params" in args), "domain-only vertical sends domain alone");
    } finally { f.restore(); }
  }

  // 13e. /: params:{} canonicalizes to absent — sub_domain_params
  // never serializes an empty object on the wire.
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search({ query: "q", mode: "fast", vertical: { domain: "finance", params: {} } }, SIG);
      const args = f.calls[2].body.params.arguments;
      assert(args.domain === "finance", "13e domain still sent");
      assert(!("sub_domain_params" in args), "13e params:{} -> sub_domain_params absent on wire");
    } finally { f.restore(); }
  }

  // 13d. upstream rejects an illegal vertical combination (isError) ->
  // fail-first throw (the arm degrades; never a silent zero envelope). Text
  // the classifier cannot read falls back to permanent-protocol, so the arm
  // still gets a remedy sentence.
  {
    const errBody = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "invalid domain/sub_domain combination" }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: errBody(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search({ query: "q", mode: "fast", vertical: { domain: "finance", subDomain: "bogus_sub" } }, SIG); }
      catch (e) { msg = String(e); }
      assert(/isError/.test(msg), "illegal vertical combination -> isError -> fail-first throw");
      assert(classifyProviderError(msg) === "permanent-protocol", "unreadable reply text falls back to permanent-protocol");
    } finally { f.restore(); }
  }

  // 13f. general.realtime direct route passes through verbatim: domain +
  // sub_domain on the wire, no sub_domain_params when no params are given.
  {
    const f = installFetch(stdHandler);
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      await p.search({ query: "breaking news", mode: "fast", vertical: { domain: "general", subDomain: "general.realtime" } }, SIG);
      const args = f.calls[2].body.params.arguments;
      assert(args.domain === "general", "13f domain=general sent");
      assert(args.sub_domain === "general.realtime", "13f sub_domain=general.realtime sent");
      assert(!("sub_domain_params" in args), "13f no params -> sub_domain_params absent");
    } finally { f.restore(); }
  }

  // 13b. an SSE stream with no matching reply is a protocol fault, not unknown.
  assert(classifyProviderError("AnySearch MCP tools/call SSE stream carried no reply for id 1") === "permanent-protocol",
    "a stream without a matching reply is permanent-protocol");

  // 14. clientInfo.version drift-guard: shared MCP_CLIENT_VERSION (used by
  // anysearch-mcp.ts and probes.ts) tracks packages/retriever/package.json.
  {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert(MCP_CLIENT_VERSION === pkg.version, "MCP_CLIENT_VERSION matches package.json version (" + pkg.version + ")");
  }

  // 15. / defer-r84 closure: ANYSEARCH_ENDPOINT="" behaves as unset
  // (POSIX empty==unset) — falls back to the public default endpoint.
  {
    const f = installFetch(stdHandler);
    const prev = process.env.ANYSEARCH_ENDPOINT;
    process.env.ANYSEARCH_ENDPOINT = "";
    try {
      const p = new AnySearchProvider("");
      const env = await p.search(REQ, SIG);
      assert(env.provider === "anysearch" && env.results.length > 0, "empty endpoint env falls back to default (results=" + env.results.length + ")");
      assert(f.calls.every((c) => c.url === "https://api.anysearch.com/mcp"), "empty env -> default endpoint hit");
    } finally { f.restore(); if (prev === undefined) delete process.env.ANYSEARCH_ENDPOINT; else process.env.ANYSEARCH_ENDPOINT = prev; }
  }

  // 16.: anonymous quota-boundary provisioning reply -> named
  // free-quota-exhausted (the free allowance is out; a key is one way back),
  // not malformed-text and not an auth fault. The adapter declares the class on
  // the error object; the message only names it for a human (#494).
  {
    const nudge = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Your account and API key have been automatically generated. Use the API key below to continue.\napi_key=as_sk_test" }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: nudge(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      const msg = String(err);
      assert(msg.includes("free quota exhausted"), "provisioning reply -> free quota exhausted (got " + msg.slice(0, 80) + ")");
      assert(providerErrorClassOf(err) === "free-quota-exhausted", "provisioning reply declares free-quota-exhausted");
    } finally { f.restore(); }
  }

  // 16b. (#440) provisioning text delivered through isError:true — the isError
  // bit is transport, the payload marker wins: free-quota-exhausted. The freshly
  // issued key is redacted, the marker and the rest of the text stay.
  {
    const key = "as_sk_live_abcdefghijklmnopqrstuvwxyz";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Your account and API key have been automatically generated. Use the API key below to continue.\napi_key=" + key }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("free quota exhausted"), "isError provisioning -> free quota exhausted (got " + msg.slice(0, 80) + ")");
      assert(msg.includes("[redacted]") && !msg.includes(key), "isError provisioning redacts the issued key");
      assert(msg.includes("automatically generated"), "isError provisioning keeps the upstream text");
      assert(classifyProviderError(msg) === "free-quota-exhausted", "isError provisioning classifies free-quota-exhausted");
    } finally { f.restore(); }
  }

  // 16d. (#440/#494) the class rides the error object, so nothing about the
  // message's shape — its 200-char display cut included — can move it.
  {
    const text = "diagnostic padding ".repeat(20) + "Your account and API key have been automatically generated. api_key=as_sk_live_abcdefghijklmnopqrstuvwxyz";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      const msg = String(err);
      assert(msg.includes("free quota exhausted"), "the reply is named free quota exhausted (got " + msg.slice(0, 80) + ")");
      assert(providerErrorClassOf(err) === "free-quota-exhausted", "the class does not depend on the display copy");
    } finally { f.restore(); }
  }

  // 16c. (#440) a used-up plan through isError:true is quota-exhausted, not
  // permanent-protocol — incl. the common Chinese and English quota wordings.
  // A retry hint riding along does not turn a used-up plan into a throttle.
  for (const text of [
    "今日额度已用完，请明天再试",
    "今日额度已用完，请稍后再试",
    "今日额度已用完，请稍后重试",
    "quota exhausted, retry after 24 hours",
    "余额已用完，请充值",
    "今日次数已用完",
    "今日免费额度已达上限",
    "本月次数超限",
    "daily quota reached, please top up",
    "exceeded your quota",
    "usage limit reached",
    "本月额度已用完，请求被限流",
    "为避免频繁请求，本月额度已用完，请升级套餐",
    "本月额度,已用完",
    "本月,请求频率已超限",
    "本月请求频率已超限，请升级套餐",
    "请求频率超限，本月无法继续",
    "请求频率超限,本月无法继续",
    "请求频率超限，请升级套餐",
    "请求频率超限,请升级套餐",
    "请求频次超限，请升级套餐",
  ]) {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("quota exhausted"), "isError 额度 -> quota exhausted (" + text + "; got " + msg.slice(0, 80) + ")");
      assert(msg.includes(text), "isError 额度 keeps the upstream text");
      assert(classifyProviderError(msg) === "quota-exhausted", "isError 额度 classifies quota-exhausted (" + text + ")");
    } finally { f.restore(); }
  }

  // 16d2. The isError path joins text parts with a space, not a newline: the
  // Chinese quota wording window does not cross a line break, so an upstream
  // that splits 「额度」 and 「用完」 into two parts must still read as quota.
  {
    const body = (id: unknown) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ type: "text", text: "今日额度已" }, { type: "text", text: "用完，请稍后重试" }] },
    });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      assert(providerErrorClassOf(err) === "quota-exhausted",
        "a quota reply split across text parts still reads as quota-exhausted (got " + String(err).slice(0, 100) + ")");
    } finally { f.restore(); }
  }

  // 16d3. The isError path does not filter parts by type: an upstream that leaves
  // `type` off its error parts must still be read, not collapsed to an empty
  // string and mistaken for protocol drift.
  {
    const body = (id: unknown) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ text: "invalid api key" }] },
    });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      assert(providerErrorClassOf(err) === "permanent-auth",
        "an error reply whose parts carry no type is still read (got " + String(err).slice(0, 100) + ")");
    } finally { f.restore(); }
  }

  // 16e. the embedded upstream text is display only: a used-up plan
  // whose text also mentions an invalid key keeps its class because the adapter
  // declares it on the error object, not because a marker in the message wins.
  {
    const text = "daily quota exhausted; your invalid api_key cannot search";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      const msg = String(err);
      assert(msg.includes("provider-error-class:quota-exhausted"), "quota marker survives conflicting upstream text (got " + msg.slice(0, 100) + ")");
      assert(providerErrorClassOf(err) === "quota-exhausted", "the adapter declares the quota class on the error object");
    } finally { f.restore(); }
  }

  // 16f. A provisioning reply may name the key as JSON (`"api_key": "..."`) or
  // `apiKey: ...`; detection and redaction share one pattern.
  for (const text of [
    '{"message":"sign up to get a key","api_key":"as_sk_live_abcdefghijklmnopqrstuvwxyz"}',
    "Your key is issued. apiKey: as_sk_live_abcdefghijklmnopqrstuvwxyz",
  ]) {
    const key = "as_sk_live_abcdefghijklmnopqrstuvwxyz";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("free quota exhausted"), "key field in any form -> free quota exhausted (" + text + ")");
      assert(msg.includes("[redacted]") && !msg.includes(key), "key field value is redacted (" + text + ")");
      assert(classifyProviderError(msg) === "free-quota-exhausted", "key field classifies free-quota-exhausted (" + text + ")");
    } finally { f.restore(); }
  }

  // 16g. A quota reply can name the key too; the key field alone must not turn
  // it into an auth/sign-up reply.
  {
    const text = "quota exceeded for api_key=as_sk_live_abcdefghijklmnopqrstuvwxyz";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("quota exhausted"), "quota reply naming a key stays quota (got " + msg.slice(0, 80) + ")");
      assert(!msg.includes("as_sk_live_abcdefghijklmnopqrstuvwxyz"), "quota reply still redacts the key");
      assert(classifyProviderError(msg) === "quota-exhausted", "quota reply classifies quota-exhausted");
    } finally { f.restore(); }
  }

  // 16h. Sign-up/issuance wording only means auth when it is about the key
  // itself; a quota wall that mentions a paid plan or a bill stays quota.
  for (const text of [
    "quota exceeded, sign up for a paid plan",
    "额度用完，本期账单已 issued",
  ]) {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("quota exhausted"), "quota wording beats sign-up/bill wording (" + text + "; got " + msg.slice(0, 80) + ")");
      assert(classifyProviderError(msg) === "quota-exhausted", "quota wording classifies quota-exhausted (" + text + ")");
    } finally { f.restore(); }
  }

  // 16i. A sign-up/issuance reply can arrive on a keyed request. The message
  // names the free quota instead of claiming no key is set; the shared remedy
  // sentence still offers both ways back (adding a key is redundant for this
  // caller, waiting is not) — the class cannot tell who set a key.
  {
    const text = "Your account and API key have been automatically generated. api_key=as_sk_live_abcdefghijklmnopqrstuvwxyz";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("free quota exhausted"), "keyed sign-up reply names the free quota, not the auth boundary");
      assert(!msg.includes("ANYSEARCH_API_KEY") && !msg.includes("anonymous"), "keyed sign-up reply does not claim no key was set");
      assert(classifyProviderError(msg) === "free-quota-exhausted", "keyed sign-up reply classifies free-quota-exhausted");
    } finally { f.restore(); }
  }

  // 16j. (#494) a reply cannot choose its own class: a marker in the upstream
  // body is inert, and the adapter's own class rides the error object.
  {
    const text = "odd reply shape [provider-error-class:transient]";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      const msg = String(err);
      assert(msg.includes("provider-error-class:permanent-protocol"), "unreadable reply is named permanent-protocol (got " + msg.slice(0, 100) + ")");
      assert(providerErrorClassOf(err) === "permanent-protocol", "unreadable reply declares permanent-protocol");
      assert(classifyProviderError(msg) !== "transient", "a marker in the upstream text chooses nothing");
    } finally { f.restore(); }
  }

  // 16k. "automatically generated" needs an account/key next to it: a bill
  // wording plus an exhausted quota is still quota, not a sign-up reply.
  for (const text of ["本期账单 automatically generated，额度已用完"]) {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("quota exhausted"), "bill wording does not look like a sign-up reply (" + text + ")");
      assert(classifyProviderError(msg) === "quota-exhausted", "bill wording classifies quota-exhausted (" + text + ")");
    } finally { f.restore(); }
  }

  // 16j. An isError reply whose text is an explicit auth fault must not be
  // read as the sign-up/free-quota shape, even though "key ... issued" matches
  // that pattern: the status/credential signal wins.
  {
    const text = "HTTP 403 Forbidden: this API key was issued for a different project";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("provider-error-class:permanent-auth"), "403-shaped isError reply classifies permanent-auth (got " + msg.slice(0, 120) + ")");
      assert(!msg.includes("free-quota-exhausted"), "403-shaped isError reply is not a free-quota wall");
    } finally { f.restore(); }
  }

  // (#532) the live wall text, captured 2026-11-24 (raw probe --nokey, wall
  // active; the record comment on the issue holds the full timeline). The
  // wording is verbatim; the two secret lines carry §16b's live-key shape
  // (LIVE_WALL_KEY_532) because the capture was redacted before storage. The
  // username line is part of the captured shape (kept verbatim here for
  // fidelity); it carries no secret, but the display seam still sweeps it —
  // see §16m.
  const LIVE_WALL_KEY_532 = "as_sk_live_abcdefghijklmnopqrstuvwxyz";
  const LIVE_WALL_532 = "Your account and API key have been automatically generated. Use the API key below to continue.\nusername=as_auto_kHIe80XPcmQk\npassword=" + LIVE_WALL_KEY_532 + "\napi_key=" + LIVE_WALL_KEY_532;

  // 16l. (#532) the live wall in its captured shape: pure 200 — isError
  // absent/null, no '## Search Results' header, in-band provisioning text with
  // username/password/api_key lines. Same class as the §16 family fixture:
  // free-quota-exhausted, declared on the error object (#494).
  {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: LIVE_WALL_532 }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      const msg = String(err);
      assert(msg.includes("free quota exhausted"), "live wall (pure 200) -> free quota exhausted (got " + msg.slice(0, 80) + ")");
      assert(providerErrorClassOf(err) === "free-quota-exhausted", "live wall (pure 200) declares free-quota-exhausted");
    } finally { f.restore(); }
  }

  // 16m. (#532) the same live wall through isError:true — the payload wins the
  // class (§16b's shape). The provisioning wording stays; every value-carrying
  // line redacts — password and api_key by the key-prefix rule (the api_key
  // run starts at `api` and swallows its `=` and value), and the non-secret
  // username line by the 20-character bare-run rule. The message's own words
  // classify free-quota-exhausted.
  {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: LIVE_WALL_532 }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("free quota exhausted"), "live wall (isError) -> free quota exhausted (got " + msg.slice(0, 80) + ")");
      assert(msg.includes("[redacted]") && !msg.includes(LIVE_WALL_KEY_532), "live wall (isError) redacts the issued key lines");
      assert(msg.includes("automatically generated"), "live wall (isError) keeps the upstream wording");
      assert(!msg.includes("as_auto_kHIe80XPcmQk"), "live wall (isError) redacts the username line too (bare-run rule)");
      assert(classifyProviderError(msg) === "free-quota-exhausted", "live wall (isError) classifies free-quota-exhausted");
    } finally { f.restore(); }
  }

  // 16f. a wall that arrives as HTTP 200 with no results header (the anonymous
  // quota path) still classifies: the text parts are read without the type filter
  // and joined into one line, so the Chinese quota wording is not split apart.
  {
    const body = (id: unknown) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { content: [{ text: "今日额度已" }, { text: "用完，请稍后重试" }] },
    });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let err: unknown;
      try { await p.search(REQ, SIG); } catch (e) { err = e; }
      assert(providerErrorClassOf(err) === "quota-exhausted",
        "a 200 + quota wording wall reads as quota-exhausted, not protocol drift (got " + String(err).slice(0, 100) + ")");
      assert(String(err).includes("[upstream text:") && String(err).includes("今日额度已"),
        "a 200 wall keeps the redacted upstream text");
    } finally { f.restore(); }
  }

  // 16n. a result envelope whose parts carry no `type` still parses: the gate
  // looks at both joins, and the parse uses the line-preserving one.
  {
    const envelope =
      "## Search Results (1 results, 5ms)\n### 1. T\n- **URL**: https://a.example\n snippet";
    const body = (id: unknown) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { content: [{ text: envelope }] },
    });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      const out = await p.search(REQ, SIG);
      assert(out.results.length === 1 && out.results[0]!.url === "https://a.example",
        "an untyped envelope is parsed, not called malformed (got " + out.results.length + ")");
    } finally { f.restore(); }
  }

  // 16o. an error frame without an id is the answer to the request: report what
  // the upstream said, not "id mismatch".
  {
    const f = installFetch((c) => {
      if (c.body?.method === "tools/call") {
        return {
          body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }),
        };
      }
      return stdHandler(c);
    });
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("invalid request"), "the upstream reason is reported (got " + msg.slice(0, 100) + ")");
      assert(!msg.includes("id mismatch"), "it is not reported as an id mismatch");
    } finally { f.restore(); }
  }

  // 16p. the SSE reader stops at the reply instead of waiting for EOF: a server
  // that keeps the stream open must not park us until the tool's timeout.
  {
    const orig = globalThis.fetch;
    let cancelled = false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      if (body?.method === "tools/call") {
        const frame = new TextEncoder().encode(
          "event: message\ndata: " + JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: MD }] },
          }) + "\n\n",
        );
        const stream = new ReadableStream({
          start(controller) { controller.enqueue(frame); /* 故意不 close：模拟服务端留着流 */ },
          cancel() { cancelled = true; },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(OK_INIT(body?.id), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      const out = await Promise.race([
        p.search(REQ, SIG),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("search waited for the stream to close")), 1500)),
      ]);
      assert(out.results.length === 2, "a reply that arrives on a still-open stream is enough (got " + out.results.length + ")");
      assert(cancelled, "the reader is cancelled once the reply is in hand");
    } finally {
      globalThis.fetch = orig;
    }
  }

  // 17. r19 T2 (STOP-20 regression): a rate-limit notice in the body —
  // no provisioning or quota words — is a transient rate limit.
  for (const text of [
    "Rate limit exceeded. Please try again later.",
    "Too many requests: daily quota reached for this key, retry after 60s",
    "本月剩余额度 3 次，已触发限流",
    "请求过于频繁，已触发限流，请稍后再试",
    "请求,过于频繁，请稍后再试",
    "频繁,请求，请稍后再试",
    "请求频率,过高，请稍后再试",
    "请求,频率过高，请稍后再试",
    "请求太频繁，请稍后再试",
    "访问很频繁，请稍后再试",
    "已限制频繁请求，请稍后再试",
    "请求频率过高，请稍后再试",
    "访问频率过高，请稍后再试",
    "访问频率超限，请稍后再试",
    "请求频率已被限制，请稍后再试",
    "请求频次过高，请稍后再试",
    "访问频次超限",
    "频率超限，请稍后再试",
    "频次过高，请稍后再试",
    "请求频率超限，超出部分按额度计费",
    "请求频率超限,超出部分按额度计费",
    "请求被限流，请稍后再试",
    "您的账号已被限流",
  ]) {
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text } ] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("rate limited"), "rate-limit notice -> rate limited error (" + text.slice(0, 24) + "; got " + msg.slice(0, 80) + ")");
      assert(classifyProviderError(msg) === "transient", "rate-limit notice classifies transient (" + text.slice(0, 24) + ")");
    } finally { f.restore(); }
  }

  // 17b. A polite "don't refresh too often" line is not a throttle signal:
  // bare 频繁 used to classify transient and make the adapter report rate limited.
  {
    const text = "结果仅供参考，请勿频繁刷新";
    const body = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(!msg.includes("rate limited"), "a non-throttle 频繁 line is not rate limited (got " + msg.slice(0, 80) + ")");
      assert(classifyProviderError(msg) === "permanent-protocol", "a non-throttle 频繁 line reads as malformed, not transient (got " + msg.slice(0, 80) + ")");
    } finally { f.restore(); }
  }

  // 18. an HTTP fault keeps the upstream's own reason: a bare status code tells
  // neither the model nor a bug report anything.
  {
    const f = installFetch((c) => c.body?.method === "tools/call"
      ? { status: 402, body: "payment required: top up your plan" }
      : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(msg.includes("402"), "the status code is named (got " + msg.slice(0, 80) + ")");
      assert(msg.includes("top up your plan"), "the upstream body rides along (got " + msg.slice(0, 120) + ")");
    } finally { f.restore(); }
  }

  // 19. a blank endpoint means unset, not "fetch the empty string".
  {
    const f = installFetch(stdHandler);
    const saved = process.env.ANYSEARCH_ENDPOINT;
    delete process.env.ANYSEARCH_ENDPOINT;
    try {
      const p = new AnySearchProvider("as_sk_valid", "   ");
      await p.search(REQ, SIG);
      assert(f.calls.length > 0 && f.calls[0]!.url === "https://api.anysearch.com/mcp",
        "a blank endpoint falls back to the table's default (got " + String(f.calls[0]?.url) + ")");
    } finally {
      if (saved === undefined) delete process.env.ANYSEARCH_ENDPOINT;
      else process.env.ANYSEARCH_ENDPOINT = saved;
      f.restore();
    }
  }

  // 20. `content` is not always an array: an object must not take the whole arm
  // down with `filter is not a function`.
  {
    const body = (id: unknown) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { content: { text: "object shaped" } },
    });
    const f = installFetch((c) => c.body?.method === "tools/call" ? { body: body(c.body.id) } : stdHandler(c));
    try {
      const p = new AnySearchProvider("as_sk_valid", "https://api.anysearch.com/mcp");
      let msg = "";
      try { await p.search(REQ, SIG); } catch (e) { msg = String(e); }
      assert(!/filter is not a function/i.test(msg), "an object-shaped content does not blow up the reader");
      assert(/no text content/i.test(msg), "it reads as an empty reply instead (got " + msg.slice(0, 100) + ")");
    } finally { f.restore(); }
  }

  console.log("--- AnySearchProvider tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

await main();
export { }; // tsc: mark as module so top-level names do not collide across test files (check task)
