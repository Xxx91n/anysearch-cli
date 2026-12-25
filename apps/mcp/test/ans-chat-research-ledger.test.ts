// #1001 acceptance — research ledger reaches both halves of ans_chat's MCP result.
//
// The armed research tier appends the ledger line as the final text block and
// puts the same counted object in structuredContent.researchLedger. A turn
// without [research] keeps the old key set and bytes. No fetch tool means
// pageCap is null (printed as n/a), not a fake zero.
//
// Offline by construction: faux pi-ai actions, no store, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/server";
import { captureHostEnv, type CompositionResult, type DomainConfigPort } from "@anysearch-cli/kernel";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { resolveLlmConfig, SqliteSessionStore } from "@anysearch-cli/store";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAnsChat } from "../src/tools/ans-chat.tool.js";
import { createMcpToolState, type AnsChatSessionFactory } from "../src/tool-state.js";
import type { AnsChatToolResult } from "../src/ans-chat-session.js";
import { fakeLlmSession } from "./helpers/fake-llm-session.js";

const ENV_KEYS = [
  "ANS_LLM_PROVIDER", "ANS_LLM_MODEL", "ANS_LLM_BASE_URL", "ANS_LLM_API",
  "ANS_LLM_API_KEY", "ANS_LLM_CONTEXT_WINDOW", "ANS_DB_PATH", "ANS_PI_SESSION_DIR",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY",
];

const saved: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) {
  saved[key] = process.env[key];
  delete process.env[key];
}

const roots: string[] = [];

test.after(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const fakeSpan = {
  traceId: "t", spanId: "s", addEvent: () => {}, setAttributes: () => {},
  startSpan: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan), finish: () => {},
};

const USER_TOML = '[llm]\nprovider = "anthropic"\nmodel = "claude-sonnet-4-6"\n';

interface Fixture {
  home: string;
  cwd: string;
  domainsDir: string;
}

function fixture(): Fixture {
  const home = mkdtempSync(join(tmpdir(), "ans-1001-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "ans-1001-proj-"));
  roots.push(home, cwd);
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "config.toml"), USER_TOML, "utf8");
  process.env.ANS_PI_SESSION_DIR = join(cwd, "pi-sessions");
  process.env.ANS_DB_PATH = join(cwd, "anysearch.db");
  const domainsDir = join(cwd, "domains");
  mkdirSync(domainsDir, { recursive: true });
  const base = [
    "[sources]",
    "enabled = []",
    "[skills]",
    'active = ["search"]',
    "[rag]",
    'adapter = "none"',
    "[hooks]",
    'toolWhitelist = ["search"]',
  ];
  writeFileSync(join(domainsDir, "armed.toml"), ['name = "armed"', ...base, "[research]", ""].join("\n"), "utf8");
  writeFileSync(join(domainsDir, "armedbudget.toml"), [
    'name = "armedbudget"',
    ...base,
    "[research]",
    "",
    "[budget]",
    "tokenCap = 1",
    "callCap = 5",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(domainsDir, "plain.toml"), ['name = "plain"', ...base, ""].join("\n"), "utf8");
  return { home, cwd, domainsDir };
}

function domainConfig(armed: boolean): DomainConfigPort {
  return {
    sources: { enabled: [] },
    prompts: [],
    skills: { active: ["search"] },
    hooks: { toolWhitelist: ["search"] },
    rag: { adapter: "none" },
    ...(armed ? { research: {} } : {}),
  };
}

interface HarnessOptions {
  store?: SqliteSessionStore;
  budget?: DomainConfigPort["budget"];
  streamFn?: unknown;
}

function harness(
  fix: Fixture,
  responses: AssistantMessage[],
  armed: boolean,
  options: HarnessOptions = {},
): { call: (ctx?: unknown) => Promise<AnsChatToolResult> } {
  const factory: AnsChatSessionFactory = async (sessionOpts) => {
    const core = createFauxCore({ provider: sessionOpts.provider, models: [{ id: sessionOpts.model }] });
    core.setResponses(responses);
    return fakeLlmSession({
      model: core.getModel(),
      streamFn: options.streamFn ?? core.streamSimple,
      models: core,
      providerName: sessionOpts.provider,
      modelName: sessionOpts.model,
      apiKey: sessionOpts.apiKey,
      contextWindow: sessionOpts.contextWindow,
    });
  };
  const state = createMcpToolState({
    createAnsChatSession: factory,
    resolveLlmConfig: (opts = {}) => resolveLlmConfig({ ...opts, home: fix.home, cwd: fix.cwd, env: {} }),
  });
  const engine = {
    host: captureHostEnv(),
    config: {
      ...domainConfig(armed),
      ...(options.budget ? { budget: options.budget } : {}),
    },
    domainName: armed ? (options.budget ? "armedbudget" : "armed") : "plain",
    domainDeclared: true,
    domainsDirs: [fix.domainsDir],
    ...(options.store ? { store: options.store } : {}),
    retriever: {
      search: async () => ({
        results: [
          { url: "https://one.example/a", title: "A", snippet: "s", source: "exa" },
          { url: "https://two.example/b", title: "B", snippet: "s", source: "exa" },
        ],
        answers: [],
        metadata: {
          providersQueried: ["exa"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
        },
      }),
    },
    observation: { recordOperation: async (_op: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan) },
  } as unknown as CompositionResult;
  const handlers: Record<string, (args: unknown, ctx?: unknown) => Promise<AnsChatToolResult>> = {};
  const server = {
    registerTool: (name: string, _cfg: unknown, fn: (args: unknown, ctx?: unknown) => Promise<AnsChatToolResult>) => {
      handlers[name] = fn;
    },
  } as unknown as McpServer;
  registerAnsChat(server, engine, state);
  const handler = handlers["ans_chat"];
  if (!handler) throw new Error("ans_chat handler not registered");
  return { call: (ctx?: unknown) => handler({ message: "hi" }, ctx) };
}

test("armed research puts the same counted ledger in the final text block and structuredContent", async () => {
  const fix = fixture();
  const res = await harness(fix, [
    fauxAssistantMessage([fauxToolCall("search", { query: "alpha query" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("done")),
  ], true).call();

  assert.equal(res.isError, undefined, "the chat succeeds");
  assert.equal(res.content.length, 2, "answer block plus trailing ledger block");
  assert.equal(res.content[0].text.includes("done"), true, "answer stays readable");
  const expectedLine = "研究账：搜索 1 次 · 检索词 1 个 · 读页 n/a · 域名 2 个 · 失败 0 次";
  assert.equal(res.content.at(-1)?.text, expectedLine, "the final text block is the ledger line");

  const ledger = res.structuredContent?.["researchLedger"];
  assert.equal(typeof ledger, "object", "structuredLedger is an object, not text to parse");
  assert.deepEqual(ledger, {
    searches: 1,
    queries: 1,
    pagesRead: 0,
    pageCap: null,
    hosts: 2,
    failed: 0,
  }, "structuredContent carries the same counted numbers; no fetch means pageCap null");
});

test("armed research with zero tool calls still prints the all-zero ledger", async () => {
  const fix = fixture();
  const res = await harness(fix, [fauxAssistantMessage(fauxText("no tools"))], true).call();
  const expectedLine = "研究账：搜索 0 次 · 检索词 0 个 · 读页 n/a · 域名 0 个 · 失败 0 次";
  assert.equal(res.content.at(-1)?.text, expectedLine);
  assert.deepEqual(res.structuredContent?.["researchLedger"], {
    searches: 0,
    queries: 0,
    pagesRead: 0,
    pageCap: null,
    hosts: 0,
    failed: 0,
  });
});

test("without [research] the success key set and text blocks stay unchanged", async () => {
  const fix = fixture();
  const res = await harness(fix, [fauxAssistantMessage(fauxText("pong"))], false).call();
  assert.equal(res.isError, undefined);
  assert.equal(res.content.length, 1, "no ledger text block is added");
  assert.equal(res.content[0].text.startsWith("pong"), true, "answer text still starts with the model reply");
  assert.deepEqual(
    Object.keys(res.structuredContent ?? {}).sort(),
    ["context", "toolCalls", "usage"].sort(),
    "researchLedger is absent when the research tier is not armed",
  );
  assert.equal("researchLedger" in (res.structuredContent ?? {}), false);
  assert.ok(!res.content.map((b) => b.text).join("\n").includes("研究账"));
});

test("armed research keeps both ledger halves on a budget-stopped turn", async () => {
  const fix = fixture();
  const store = new SqliteSessionStore(join(fix.cwd, "budget.db"));
  try {
    const res = await harness(fix, [fauxAssistantMessage(fauxText("never called"))], true, {
      store,
      budget: { tokenCap: 1, callCap: 5 },
    }).call();

    assert.equal(res.isError, true, "a budget refusal is an error result");
    assert.equal(res.structuredContent?.["errorKind"], "budget-rejected");
    const expectedLine = "研究账：搜索 0 次 · 检索词 0 个 · 读页 n/a · 域名 0 个 · 失败 0 次";
    assert.equal(res.content.at(-1)?.text, expectedLine,
      "the budget-stopped armed turn still ends with the ledger line");
    assert.deepEqual(res.structuredContent?.["researchLedger"], {
      searches: 0,
      queries: 0,
      pagesRead: 0,
      pageCap: null,
      hosts: 0,
      failed: 0,
    }, "the budget-stopped armed turn carries the same ledger in structuredContent");
  } finally {
    store.close();
  }
});

test("armed failed turn keeps the ledger in both halves and stays an error", async () => {
  const fix = fixture();
  const res = await harness(fix, [], true, {
    streamFn: () => { throw new Error("provider refused the request"); },
  }).call();

  assert.equal(res.isError, true, "the provider failure is still an error result");
  const expectedLine = "研究账：搜索 0 次 · 检索词 0 个 · 读页 n/a · 域名 0 个 · 失败 0 次";
  assert.equal(res.content.at(-1)?.text, expectedLine, "the failed armed turn ends with the ledger line");
  assert.deepEqual(res.structuredContent?.["researchLedger"], {
    searches: 0,
    queries: 0,
    pagesRead: 0,
    pageCap: null,
    hosts: 0,
    failed: 0,
  });
});

test("unarmed failed turn stays a bare error without structuredContent", async () => {
  const fix = fixture();
  const res = await harness(fix, [], false, {
    streamFn: () => { throw new Error("provider refused the request"); },
  }).call();
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent, undefined, "unarmed failed results keep the #204 bare-error rule");
});

test("armed interrupted turn puts the ledger after the session handle block", async () => {
  const fix = fixture();
  const store = new SqliteSessionStore(join(fix.cwd, "interrupted.db"));
  try {
    const streamStarted = Promise.withResolvers<void>();
    const caller = new AbortController();
    const pending = harness(fix, [], true, {
      store,
      streamFn: () => {
        streamStarted.resolve();
        return new Promise(() => { /* stalls until the caller aborts */ });
      },
    }).call({ mcpReq: { signal: caller.signal } });

    await streamStarted.promise;
    caller.abort("test cancel");
    const res = await pending;

    assert.equal(res.structuredContent?.["interrupted"], true, "the aborted run is marked interrupted");
    const expectedLine = "研究账：搜索 0 次 · 检索词 0 个 · 读页 n/a · 域名 0 个 · 失败 0 次";
    assert.equal(res.content.at(-1)?.text, expectedLine, "the ledger line is the final text block");
    const handleBlock = res.content.at(-2)?.text ?? "";
    assert.equal(typeof JSON.parse(handleBlock).sessionId, "string", "the session handle block is second-to-last");
    assert.deepEqual(res.structuredContent?.["researchLedger"], {
      searches: 0,
      queries: 0,
      pagesRead: 0,
      pageCap: null,
      hosts: 0,
      failed: 0,
    });
  } finally {
    store.close();
  }
});
