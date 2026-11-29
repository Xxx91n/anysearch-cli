// #715 acceptance — the real MCP wiring (createDefaultEngine + buildServer)
// serves both transports from one long-lived engine, and a credential-file edit
// takes effect on the next search without a restart.
//
// The search arm is the real anysearch client pointed at a local MCP stub, so
// the key on the wire (Authorization) is what proves the new generation ran.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, createDefaultEngine } from "../src/server.js";
import type { CompositionResult } from "@anysearch-cli/kernel";
import { writeUserCredential } from "@anysearch-cli/store";
import { httpStateless, stdioRpc, type HttpHarness, type RpcHarness } from "./helpers/mcp-harness.js";

const ENV_KEYS = [
  "ANS_DB_PATH",
  "ANS_DOMAINS_DIR",
  "ANS_DOMAIN",
  "ANS_ALLOW_ENV_OVERRIDE",
  "ANS_URL_ALLOWLIST",
  "HOME",
  "USERPROFILE",
  "ANYSEARCH_ENDPOINT",
  "ANYSEARCH_API_KEY",
  "TAVILY_API_KEY",
  "EXA_API_KEY",
] as const;

interface Stub {
  endpoint: string;
  seenAuth: Array<string | undefined>;
  close: () => Promise<void>;
}

async function startAnySearchStub(): Promise<Stub> {
  const seenAuth: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seenAuth.push(req.headers["authorization"] as string | undefined);
    let parsed: { id?: number; method?: string } = {};
    try { parsed = JSON.parse(body); } catch { /* notification framing */ }
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    };
    if (parsed.method === "initialize") {
      return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } });
    }
    if (parsed.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    if (parsed.method === "tools/call") {
      return reply({ content: [{ type: "text", text: "## Search Results (0 results, 1ms)\n" }] });
    }
    return reply({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: "http://127.0.0.1:" + port + "/mcp",
    seenAuth,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

interface ReportedCredentials {
  status?: string;
  anysearch?: string;
  error?: string;
  credentialFileFault?: { kind?: string; notice?: string };
}

function reportedCredentials(payload: unknown): ReportedCredentials | null {
  if (!payload || typeof payload !== "object" || !("credentialSources" in payload)) return null;
  const value = payload.credentialSources;
  if (!value || typeof value !== "object") return null;
  // The kernel owns this record; the test reads only the fields it asserts.
  const record = value as ReportedCredentials;
  return record;
}

async function callSearch(rpc: RpcHarness, query: string) {
  const result = await rpc.rpc("tools/call", { name: "search_web", arguments: { query } });
  const payload = result?.result;
  assert.notEqual(payload?.isError, true, "search_web stays a success: " + String(payload?.content?.[0]?.text));
  const content = JSON.parse(String(payload?.content?.[0]?.text));
  return { payload, content, structured: payload?.structuredContent };
}

async function postSearch(http: HttpHarness, id: number, query: string) {
  const response = await http.post({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "search_web", arguments: { query } },
  });
  assert.equal(response.status, 200, "HTTP tools/call returns 200");
  const payload = response.json?.result;
  assert.notEqual(payload?.isError, true, "HTTP search_web stays a success");
  const content = JSON.parse(String(payload?.content?.[0]?.text));
  return { payload, content, structured: payload?.structuredContent };
}

test("one MCP engine: a key edited between calls is used by the next stdio/HTTP search, without restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-715-mcp-"));
  const domainsDir = join(dir, "domains");
  mkdirSync(domainsDir, { recursive: true });
  writeFileSync(join(domainsDir, "heatreload.toml"), [
    'name = "heatreload"',
    "[sources]",
    'enabled = ["anysearch"]',
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n"), "utf8");

  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const stub = await startAnySearchStub();
  const keyA = "sk-live-mcp-a-0123456789";
  const keyB = "sk-live-mcp-b-0123456789";
  const keyC = "sk-live-mcp-c-0123456789";
  let engine: CompositionResult | undefined;
  let rpc: RpcHarness | undefined;
  let http: HttpHarness | undefined;
  const stderr = captureStderr();

  try {
    process.env.ANS_DB_PATH = join(dir, "anysearch.db");
    process.env.ANS_DOMAINS_DIR = domainsDir;
    process.env.ANS_DOMAIN = "heatreload";
    process.env.ANS_ALLOW_ENV_OVERRIDE = "0";
    delete process.env.ANS_URL_ALLOWLIST;
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    process.env.ANYSEARCH_ENDPOINT = stub.endpoint;
    delete process.env.ANYSEARCH_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.EXA_API_KEY;
    writeUserCredential({ provider: "anysearch", apiKey: keyA }, { home: dir });

    engine = createDefaultEngine();
    rpc = await stdioRpc(buildServer(engine));
    await rpc.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "refresh-test", version: "0" } });
    rpc.notify("notifications/initialized");
    http = await httpStateless(() => buildServer(engine));

    // stdio, key A.
    const first = await callSearch(rpc, "first");
    const firstSources = reportedCredentials(first.structured);
    assert.equal(firstSources?.status, "resolved");
    assert.equal(firstSources?.anysearch, "user", "key A came from the user credential file");
    assert.ok(stub.seenAuth.every((h) => h === "Bearer " + keyA),
      "stdio used key A on the wire: " + JSON.stringify(stub.seenAuth));

    // Edit the file while the server keeps running; HTTP's next call must use B.
    writeUserCredential({ provider: "anysearch", apiKey: keyB }, { home: dir });
    const beforeB = stub.seenAuth.length;
    const second = await postSearch(http, 2, "second");
    const secondAuth = stub.seenAuth.slice(beforeB);
    assert.ok(secondAuth.length >= 3, "the HTTP call built a fresh client and handshake");
    assert.ok(secondAuth.every((h) => h === "Bearer " + keyB),
      "HTTP used key B without a restart: " + JSON.stringify(secondAuth));
    const secondSources = reportedCredentials(second.structured);
    assert.equal(secondSources?.status, "resolved", "the second result carries the new generation");
    assert.equal(secondSources?.anysearch, "user");

    // A broken file is a classified fault, and a repair is picked up next time.
    writeFileSync(join(dir, ".ans", "credentials.json"), "{ not json", "utf8");
    const beforeBroken = stub.seenAuth.length;
    const broken = await callSearch(rpc, "broken");
    const brokenSources = reportedCredentials(broken.structured);
    assert.equal(brokenSources?.status, "resolved");
    assert.equal(brokenSources?.anysearch, "none", "a file that cannot be parsed supplies no key");
    assert.equal(brokenSources?.credentialFileFault?.kind, "not-json");
    assert.match(brokenSources?.credentialFileFault?.notice ?? "", /next search/,
      "the notice says when a repair takes effect");
    assert.ok(stub.seenAuth.slice(beforeBroken).every((h) => h === undefined),
      "the broken generation sent no key: " + JSON.stringify(stub.seenAuth.slice(beforeBroken)));

    rmSync(join(dir, ".ans", "credentials.json"), { force: true });
    writeUserCredential({ provider: "anysearch", apiKey: keyC }, { home: dir });
    const beforeRepair = stub.seenAuth.length;
    const repaired = await postSearch(http, 3, "repaired");
    const repairedSources = reportedCredentials(repaired.structured);
    assert.equal(repairedSources && "credentialFileFault" in repairedSources, false,
      "the fault is gone after the repair");
    assert.ok(stub.seenAuth.slice(beforeRepair).every((h) => h === "Bearer " + keyC),
      "the repaired key reached the wire: " + JSON.stringify(stub.seenAuth.slice(beforeRepair)));

    // The secret stays out of every surface a host can read.
    assert.ok(!JSON.stringify(first).includes(keyA), "key A is not in the tool result");
    assert.ok(!JSON.stringify(second).includes(keyB), "key B is not in the tool result");
    assert.ok(!JSON.stringify(repaired).includes(keyC), "key C is not in the tool result");
    assert.ok(!stderr.read().includes(keyA) && !stderr.read().includes(keyB) && !stderr.read().includes(keyC),
      "no key reaches stderr: " + stderr.read());
  } finally {
    stderr.restore();
    await http?.close();
    await stub.close();
    if (engine) {
      (engine.store as { close?: () => void }).close?.();
      engine.observation.close();
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureStderr(): { read: () => string; restore: () => void } {
  const original = process.stderr.write;
  let text = "";
  // Node's stream write has several overloads; this stand-in records the text
  // chunks the engine writes so the secret assertion covers the whole window.
  const replacement = ((chunk: string | Uint8Array) => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  process.stderr.write = replacement;
  return {
    read: () => text,
    restore: () => { process.stderr.write = original; },
  };
}
