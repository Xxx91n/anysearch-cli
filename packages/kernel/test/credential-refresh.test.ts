// #715 acceptance — a running host rereads the search credential file before
// every fanout and swaps the provider generation only when the content changed.
//
// The provider is the REAL anysearch arm pointed at a local MCP stub, so "the
// new key was used" is observed on the wire (the Authorization header), not only
// in a record the engine wrote itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEngine, type CompositionResult } from "../src/composition";
import { withHost } from "./helpers/host";
import { RetroaererdEngine, type ProviderGeneration } from "../src/engine";
import type { SearchProvider, SearchRequest, ProviderEnvelope, FusedEnvelope } from "@anysearch-cli/retriever";
import { readUserCredentials, resolveSearchCredentials, writeUserCredential } from "@anysearch-cli/store";

const SCRUB = ["TAVILY_API_KEY", "EXA_API_KEY", "ANYSEARCH_API_KEY", "ANYSEARCH_ENDPOINT"];

function scrubEnv(): { env: NodeJS.ProcessEnv; restore: () => void } {
  const saved: Record<string, string | undefined> = {};
  for (const key of SCRUB) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return {
    env: {},
    restore: () => {
      for (const key of SCRUB) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
}

function tempHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-715-home-"));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function writeDomain(dir: string, name: string, enabled: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name + ".toml"), [
    'name = "' + name + '"',
    "[sources]",
    "enabled = [" + enabled.map((id) => JSON.stringify(id)).join(", ") + "]",
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n"), "utf8");
}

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

function closeEngine(engine: CompositionResult): void {
  (engine.store as { close?: () => void }).close?.();
  engine.observation.close();
}

interface ReportedCredentials {
  status?: string;
  anysearch?: string;
  exa?: string;
  error?: string;
  credentialFileFault?: { kind?: string };
}

/**
 * The envelope field is opaque in the retriever contract by design; the kernel
 * owns its shape. These tests read only the fields they assert.
 */
function reportedCredentials(metadata: { credentialSources?: unknown }): ReportedCredentials | null {
  const value = metadata.credentialSources;
  if (!value || typeof value !== "object") return null;
  const record = value as ReportedCredentials;
  return record;
}

function makeEnv(home: string, endpoint: string, base: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...base, HOME: home, USERPROFILE: home, ANYSEARCH_ENDPOINT: endpoint };
}

/** Capture stderr for the window in which a refresh/build report is written. */
function captureStderr(): { read: () => string; restore: () => void } {
  const original = process.stderr.write;
  let text = "";
  // Node's stream write has several overloads; this stand-in accepts the text
  // chunks the engine writes and records them for the secret assertion.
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

function mockProvider(id: string, urls: string[]): SearchProvider {
  return {
    id,
    modes: ["fast", "index", "deep", "answer"],
    async search(_req: SearchRequest): Promise<ProviderEnvelope> {
      return {
        provider: id,
        results: urls.map((url, i) => ({ url, title: id + " " + i, snippet: "s", source: id })) as ProviderEnvelope["results"],
        answers: [],
        elapsedMs: 1,
      };
    },
  };
}

test("a changed key is used on the next search, with the envelope carrying that generation", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const keyA = "sk-live-rotation-a-0123456789";
  const keyB = "sk-live-rotation-b-0123456789";
  try {
    writeDomain(domains, "refresh", ["anysearch"]);
    writeUserCredential({ provider: "anysearch", apiKey: keyA }, { home });
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => resolveSearchCredentials(e),
    }));
    try {
      // ans_chat sessions hold this array; a refresh must rebuild its contents
      // without replacing the array object.
      const cachedFetchProviders = engine.fetchProviders;
      assert.ok(cachedFetchProviders, "createEngine supplies the fetch array");
      const firstAnysearchFetch = cachedFetchProviders.find((p) => p.id === "anysearch");
      assert.ok(firstAnysearchFetch, "the anysearch page-read arm was built");

      const first = await engine.retriever.search({ query: "first", mode: "fast" });
      assert.ok(stub.seenAuth.every((h) => h === "Bearer " + keyA),
        "the first generation used key A on the wire: " + JSON.stringify(stub.seenAuth));
      const firstSources = reportedCredentials(first.metadata);
      assert.equal(firstSources?.status, "resolved");
      assert.equal(firstSources?.anysearch, "user");

      writeUserCredential({ provider: "anysearch", apiKey: keyB }, { home });
      const before = stub.seenAuth.length;
      const second = await engine.retriever.search({ query: "second", mode: "fast" });
      const secondAuth = stub.seenAuth.slice(before);
      assert.ok(secondAuth.length >= 3, "the refreshed arm did a fresh handshake (" + secondAuth.length + " requests)");
      assert.ok(secondAuth.every((h) => h === "Bearer " + keyB),
        "the next search used key B without a restart: " + JSON.stringify(secondAuth));
      const secondSources = reportedCredentials(second.metadata);
      assert.equal(secondSources?.status, "resolved");
      assert.equal(secondSources?.anysearch, "user");
      assert.ok(!JSON.stringify(second.metadata).includes(keyA), "the old key is not in the result record");
      assert.ok(!JSON.stringify(second.metadata).includes(keyB), "the new key is not in the result record either");
      assert.equal(engine.fetchProviders, cachedFetchProviders,
        "the fetch array object is reused, so a cached ans_chat session sees the swap");
      const rebuiltAnysearchFetch = cachedFetchProviders.find((p) => p.id === "anysearch");
      assert.ok(rebuiltAnysearchFetch && rebuiltAnysearchFetch !== firstAnysearchFetch,
        "the page-read arm was rebuilt inside the same array");
    } finally {
      closeEngine(engine);
    }
  } finally {
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("a broken file reports its fault, then a repair is picked up on the next search", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const repaired = "sk-live-repaired-0123456789";
  try {
    writeDomain(domains, "refresh", ["anysearch"]);
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(join(home, ".ans", "credentials.json"), "{ not json", "utf8");
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => resolveSearchCredentials(e),
    }));
    try {
      const broken = await engine.retriever.search({ query: "broken", mode: "fast" });
      const sources = reportedCredentials(broken.metadata);
      assert.equal(sources?.status, "resolved");
      assert.equal(sources?.anysearch, "none", "a file that cannot be read supplies no key");
      assert.equal(sources?.credentialFileFault?.kind, "not-json", "the fault is classified");
      assert.ok(stub.seenAuth.every((h) => h === undefined),
        "no key was sent from the broken generation: " + JSON.stringify(stub.seenAuth));

      // Repairing a file the writer refuses is the user's manual fix: remove
      // the unusable file, then store the key normally.
      rmSync(join(home, ".ans", "credentials.json"), { force: true });
      writeUserCredential({ provider: "anysearch", apiKey: repaired }, { home });
      const before = stub.seenAuth.length;
      const fixed = await engine.retriever.search({ query: "fixed", mode: "fast" });
      const fixedAuth = stub.seenAuth.slice(before);
      assert.ok(fixedAuth.every((h) => h === "Bearer " + repaired),
        "the repaired key reached the wire: " + JSON.stringify(fixedAuth));
      const fixedSources = reportedCredentials(fixed.metadata);
      assert.equal(fixedSources && "credentialFileFault" in fixedSources, false,
        "the fault is gone from the new generation");
    } finally {
      closeEngine(engine);
    }
  } finally {
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("removing a binding makes that arm keyless, and the old key is not sent", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const oldKey = "sk-live-removed-0123456789";
  try {
    writeDomain(domains, "refresh", ["anysearch"]);
    writeUserCredential({ provider: "anysearch", apiKey: oldKey }, { home });
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => resolveSearchCredentials(e),
    }));
    try {
      await engine.retriever.search({ query: "before", mode: "fast" });
      assert.ok(stub.seenAuth.every((h) => h === "Bearer " + oldKey));

      writeFileSync(join(home, ".ans", "credentials.json"), JSON.stringify({ bindings: [] }), "utf8");
      const before = stub.seenAuth.length;
      const after = await engine.retriever.search({ query: "after", mode: "fast" });
      const afterAuth = stub.seenAuth.slice(before);
      assert.ok(afterAuth.every((h) => h === undefined),
        "the removed key is not sent again: " + JSON.stringify(afterAuth));
      const sources = reportedCredentials(after.metadata);
      assert.equal(sources?.anysearch, "none", "the arm is labelled keyless");
      assert.equal(sources && "credentialFileFault" in sources, false, "an empty file is not a fault");
    } finally {
      closeEngine(engine);
    }
  } finally {
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("a throwing resolver is retried once, then falls back to env-only without carrying the old file key", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const fileKey = "sk-live-old-file-0123456789";
  let calls = 0;
  let throwing = false;
  try {
    writeDomain(domains, "refresh", ["anysearch"]);
    writeUserCredential({ provider: "anysearch", apiKey: fileKey }, { home });
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => {
        calls += 1;
        if (throwing) throw new Error("EACCES: credentials.json is unreadable");
        return resolveSearchCredentials(e);
      },
    }));
    try {
      await engine.retriever.search({ query: "healthy", mode: "fast" });
      assert.ok(stub.seenAuth.every((h) => h === "Bearer " + fileKey));

      throwing = true;
      const beforeCalls = calls;
      const beforeAuth = stub.seenAuth.length;
      const failed = await engine.retriever.search({ query: "failed", mode: "fast" });
      assert.equal(calls - beforeCalls, 2, "one refresh retries the thrown read exactly once");
      const auth = stub.seenAuth.slice(beforeAuth);
      assert.ok(auth.every((h) => h === undefined),
        "the old file key is not used as a fallback: " + JSON.stringify(auth));
      const sources = reportedCredentials(failed.metadata);
      assert.equal(sources?.status, "failed", "the failure is its own state");
      assert.match(sources?.error ?? "", /could not be read/, "the classified reason travels");

      throwing = false;
      const recovered = await engine.retriever.search({ query: "recovered", mode: "fast" });
      const recoveredSources = reportedCredentials(recovered.metadata);
      assert.equal(recoveredSources?.status, "resolved", "the next successful read installs a resolved generation");
      assert.equal(recoveredSources?.anysearch, "user");
    } finally {
      closeEngine(engine);
    }
  } finally {
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("a key that cannot build is absent from the new generation, with the old arm not kept", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const oldExa = "sk-live-old-exa-0123456789";
  const unusableExa = "sk-unusable\nheader-fault";
  const anyKey = "sk-live-any-0123456789";
  const stderr = captureStderr();
  try {
    writeDomain(domains, "refresh", ["exa", "anysearch"]);
    writeUserCredential({ provider: "exa", apiKey: oldExa }, { home });
    writeUserCredential({ provider: "anysearch", apiKey: anyKey }, { home });
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => resolveSearchCredentials(e),
    }));
    try {
      // Rotate to a value the real exa constructor cannot use. The old arm built
      // at startup, but it is never queried here: the new generation must drop it.
      writeFileSync(join(home, ".ans", "credentials.json"), JSON.stringify({
        bindings: [
          { provider: "exa", apiKey: unusableExa },
          { provider: "anysearch", apiKey: anyKey },
        ],
      }), "utf8");
      assert.deepEqual(readUserCredentials({ home }).bindings.map((b) => b.provider).sort(), ["anysearch", "exa"]);

      const envelope: FusedEnvelope = await engine.retriever.search({ query: "build-fail", mode: "fast" });
      assert.deepEqual(envelope.metadata.providersQueried, ["anysearch"],
        "the arm that cannot build is absent; the old exa arm is not retained");
      assert.equal(envelope.metadata.providerBuildErrors?.exa,
        "permanent: missing/invalid credential — set the provider's API key env");
      const sources = reportedCredentials(envelope.metadata);
      assert.equal(sources?.exa, "user", "the label names where the unusable key came from");
      assert.ok(!stderr.read().includes(unusableExa), "the key-shaped value never reaches stderr");
    } finally {
      closeEngine(engine);
    }
  } finally {
    stderr.restore();
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("concurrent searches share one refresh: one resolver pass, one generation", async () => {
  const { home, cleanup } = tempHome();
  const scrub = scrubEnv();
  const stub = await startAnySearchStub();
  const domains = join(home, "domains");
  const keyA = "sk-live-concurrent-a-0123456789";
  const keyB = "sk-live-concurrent-b-0123456789";
  let reads = 0;
  try {
    writeDomain(domains, "refresh", ["anysearch"]);
    writeUserCredential({ provider: "anysearch", apiKey: keyA }, { home });
    const env = makeEnv(home, stub.endpoint, scrub.env);
    const engine = createEngine("refresh", withHost({
      dbPath: ":memory:",
      domainsDirs: [domains],
      env,
      searchCredentials: (e) => {
        reads += 1;
        return resolveSearchCredentials(e);
      },
    }));
    try {
      await engine.retriever.search({ query: "warm", mode: "fast" });
      writeUserCredential({ provider: "anysearch", apiKey: keyB }, { home });
      const before = reads;
      const [one, two] = await Promise.all([
        engine.retriever.search({ query: "one", mode: "fast" }),
        engine.retriever.search({ query: "two", mode: "fast" }),
      ]);
      assert.equal(reads - before, 1, "both concurrent searches waited on one refresh");
      assert.equal(one.metadata.credentialSources, two.metadata.credentialSources,
        "both results report the same generation object");
      const oneSources = reportedCredentials(one.metadata);
      const twoSources = reportedCredentials(two.metadata);
      assert.equal(oneSources?.anysearch, "user");
      assert.equal(twoSources?.anysearch, "user");
    } finally {
      closeEngine(engine);
    }
  } finally {
    await stub.close();
    scrub.restore();
    cleanup();
  }
});

test("an in-flight search keeps its old generation while a new one takes over", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const oldProvider: SearchProvider = {
    id: "old",
    modes: ["fast"],
    async search(): Promise<ProviderEnvelope> {
      started.resolve();
      await release.promise;
      return {
        provider: "old",
        results: [{ url: "https://example.com/old", title: "old", snippet: "s", source: "old" }],
        answers: [],
        elapsedMs: 1,
      };
    },
  };
  const newProvider = mockProvider("new", ["https://example.com/new"]);
  let current: ProviderGeneration = {
    providers: [oldProvider],
    credentialSources: { status: "resolved", tavily: "none", exa: "none", anysearch: "user" },
    providerBuildErrors: {},
  };
  const engine = new RetroaererdEngine([oldProvider], {
    requestTimeoutMs: 5000,
    beforeSearch: () => current,
  });
  const first = engine.search({ query: "old", mode: "fast" });
  await started.promise;

  current = {
    providers: [newProvider],
    credentialSources: { status: "resolved", tavily: "none", exa: "none", anysearch: "none" },
    providerBuildErrors: { old: "unexpected construction fault" },
  };
  engine.replaceProviders(current);
  const second = engine.search({ query: "new", mode: "fast" });
  release.resolve();

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult.metadata.providersQueried, ["old"],
    "the in-flight request still queried the old provider");
  assert.deepEqual(secondResult.metadata.providersQueried, ["new"],
    "the new request only queried the new generation");
  const firstSources = reportedCredentials(firstResult.metadata);
  const secondSources = reportedCredentials(secondResult.metadata);
  assert.equal(firstSources?.anysearch, "user", "the old result reports the generation it used");
  assert.equal(secondSources?.anysearch, "none", "the new result reports the new generation");
  assert.deepEqual(secondResult.metadata.providerBuildErrors, { old: "unexpected construction fault" },
    "the build record travels with the generation it describes");
});

test("a manually registered arm survives a credential generation swap", async () => {
  const manual = mockProvider("manual", ["https://example.com/manual"]);
  const engine = new RetroaererdEngine([], {
    requestTimeoutMs: 5000,
    beforeSearch: () => ({ providers: [], providerBuildErrors: {} }),
  });
  (engine as unknown as { registerProvider: (p: SearchProvider) => void }).registerProvider(manual);

  const first = await engine.search({ query: "manual", mode: "fast" });
  assert.deepEqual(first.metadata.providersQueried, ["manual"],
    "the manual arm is in the generation before any swap");

  engine.replaceProviders({ providers: [], providerBuildErrors: {} });
  const second = await engine.search({ query: "manual again", mode: "fast" });
  assert.deepEqual(second.metadata.providersQueried, ["manual"],
    "the manual arm is merged into the generation the hook returns");
});

test("an already-aborted search skips the credential refresh but still fans out once", async () => {
  let refreshes = 0;
  const manual = mockProvider("aborted", ["https://example.com/aborted"]);
  const engine = new RetroaererdEngine([manual], {
    requestTimeoutMs: 5000,
    beforeSearch: () => {
      refreshes++;
      return { providers: [], providerBuildErrors: {} };
    },
  });
  const controller = new AbortController();
  controller.abort();
  const result = await engine.search({ query: "aborted", mode: "fast", signal: controller.signal });
  assert.equal(refreshes, 0, "a pre-aborted request does not reread credentials");
  assert.deepEqual(result.metadata.providersQueried, ["aborted"],
    "the fanout still runs once so the arm can observe the aborted signal");
});
