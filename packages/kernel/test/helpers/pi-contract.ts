// Shared scaffolding for the PI contract group (#910).
//
// AgentSession, its JSONL record, extension payloads and the tool registry are
// the real pi-coding-agent objects; only the network and model reply are
// scripted. A mismatch reports the first drift with expected/actual and the PI
// versions actually installed.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentSession,
  ExtensionFactory,
  InlineExtension,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import { loadPiCodingAgent } from "../../src/pi-sdk";
import { readMessageText } from "../../src/message-text";
import type { RetrieverPort } from "../../src/ports";

type Sdk = Awaited<ReturnType<typeof loadPiCodingAgent>>;

const CONTRACT_PROVIDER = "anysearch-contract";
const CONTRACT_MODEL_ID = "contract-model";

/** The version actually installed, read from the resolved package rather than the manifest pin. */
function installedVersion(pkg: string): string {
  try {
    const url = (import.meta as any).resolve(pkg) as string;
    let dir = dirname(fileURLToPath(url));
    while (true) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) {
        const manifest = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
        if (manifest.name === pkg && typeof manifest.version === "string") return manifest.version;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* not resolvable: the report says "unresolved" instead of a version */ }
  return "unresolved";
}

/** `pi-coding-agent 1.8.0, pi-agent-core 1.8.0, pi-ai 1.8.0` — the three packages a drift must name. */
const CONTRACT_PI_VERSIONS = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
].map((pkg) => pkg.replace("@earendil-works/pi-", "pi-") + " " + installedVersion(pkg)).join(", ");

interface ContractProviderCall {
  context: any;
}

interface ContractHarnessOptions {
  /** The anysearch session handle. Persistent fixtures use it as the PI session id. */
  sessionId?: string;
  /** Write a real JSONL record. The record test is the only caller that needs one. */
  persist?: boolean;
  tools?: AgentTool[];
  toolNames?: string[];
  extension?: ExtensionFactory;
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
  /** Scripted provider. Receives exactly the arguments PI passed to streamSimple. */
  stream: (model: any, context: any, options: any) => any;
}

export interface ContractHarness {
  sdk: Sdk;
  session: AgentSession;
  sessionManager: SessionManager;
  calls: ContractProviderCall[];
  cleanup: () => void;
}

/**
 * Build one real AgentSession with a scripted provider. This mirrors the
 * production wiring in `PiAgentRuntime` closely enough that the contract is
 * about PI, not about a locally invented look-alike.
 */
export async function createContractHarness(options: ContractHarnessOptions): Promise<ContractHarness> {
  const cwd = mkdtempSync(join(tmpdir(), "ans-pi-contract-"));
  try {
    return await buildContractHarness(cwd, options);
  } catch (error) {
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { /* OS temp */ }
    throw error;
  }
}

async function buildContractHarness(cwd: string, options: ContractHarnessOptions): Promise<ContractHarness> {
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir, { recursive: true });

  const sdk = await loadPiCodingAgent();
  const calls: ContractProviderCall[] = [];
  const modelRuntime = await sdk.ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const modelId = CONTRACT_MODEL_ID;
  const api: any = "openai-completions";
  modelRuntime.registerProvider(CONTRACT_PROVIDER, {
    name: "AnySearch contract probe",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "contract-provider-key",
    api,
    models: [{
      id: modelId,
      name: modelId,
      api,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 200_000,
      maxTokens: 4096,
    }],
    streamSimple: (model: any, context: any, streamOptions: any) => {
      calls.push({ context });
      return options.stream(model, context, streamOptions);
    },
  });
  const model = modelRuntime.getModel(CONTRACT_PROVIDER, modelId);
  if (!model) throw new Error("the synthetic provider did not expose " + modelId);

  const settingsManager = sdk.SettingsManager.inMemory(
    options.compaction ? { compaction: options.compaction } : {},
  );
  const sessionOptions = options.sessionId ? { id: options.sessionId } : undefined;
  const sessionManager = options.persist
    ? sdk.SessionManager.create(cwd, join(cwd, "pi-sessions"), sessionOptions)
    : sdk.SessionManager.inMemory(cwd, sessionOptions);

  const extensionFactories: InlineExtension[] = options.extension
    ? [{ name: "contract-probe", factory: options.extension }]
    : [];
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPrompt: "PI contract probe: answer briefly.",
    // Zero host discovery: the operator's AGENTS.md, skills and prompt
    // templates must not change what this contract sees.
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories,
  });
  await resourceLoader.reload();

  const created = await sdk.createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: "off",
    settingsManager,
    resourceLoader,
    sessionManager,
    customTools: (options.tools ?? []) as unknown as ToolDefinition[],
    tools: options.toolNames ?? (options.tools ?? []).map((tool) => tool.name),
  });

  return {
    sdk,
    session: created.session,
    sessionManager,
    calls,
    cleanup: () => {
      try { created.session.dispose(); } catch { /* already disposed */ }
      try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch { /* OS temp */ }
    },
  };
}

/** A complete assistant message PI accepts on the terminal `done` event. */
export function contractReply(
  text: string,
  overrides: {
    stopReason?: "stop" | "toolUse" | "length";
    usage?: any;
    toolCalls?: Array<{ id: string; name: string; arguments: any }>;
  } = {},
): any {
  const content: any[] = [];
  if (text) content.push({ type: "text", text });
  for (const call of overrides.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments });
  }
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: CONTRACT_PROVIDER,
    model: CONTRACT_MODEL_ID,
    usage: overrides.usage ?? {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: overrides.stopReason ?? (overrides.toolCalls?.length ? "toolUse" : "stop"),
    timestamp: Date.now(),
  };
}

/** One scripted reply stream with the terminal message and PI's `result()` seam. */
export function contractStream(message: any): any {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      for (const block of message.content ?? []) {
        if (block?.type === "text" && block.text) {
          yield { type: "text_delta", contentIndex: 0, delta: block.text, partial: message };
        }
      }
      yield { type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message };
    },
    result: async () => message,
  };
}

/** A stream function that hands out the replies in order; the last reply repeats. */
export function sequenceStream(...replies: any[]): (model: any, context: any, options: any) => any {
  let index = 0;
  return () => contractStream(replies[Math.min(index++, replies.length - 1)]);
}

/** The `error` terminal shape PI reads: a failed turn that must not look like an answer. */
export function contractErrorStream(marker: string): any {
  const error = {
    ...contractReply(""),
    stopReason: "error",
    errorMessage: marker,
    content: [],
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...error, content: [] } };
      yield { type: "error", reason: "error", error };
    },
    result: async () => error,
  };
}

/** A retriever stub with one result; the network stays out of the contract. */
export function contractRetriever(url = "https://probe.example/a"): RetrieverPort {
  return {
    async search(): Promise<FusedEnvelope> {
      return {
        results: [{ url, title: "probe result", snippet: "probe snippet", source: "tavily" }],
        answers: [],
        metadata: {
          providersQueried: ["tavily"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
        },
      };
    },
  };
}

/** One tool definition with the four fields PI requires, mirroring an AgentTool. */
export function contractTool(name: string, text: string): AgentTool {
  return {
    name,
    label: name,
    description: "PI contract probe tool",
    parameters: Type.Object({ query: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text }], details: {} }),
  } as any;
}

/** A no-op budget ledger for the per-call settlement path. */
export function contractLedger(): any {
  return {
    reserveCalls: () => true,
    settleCalls: () => {},
    reserveTokens: () => true,
    settleTokens: () => {},
    reserveUsd: () => true,
    settleUsd: () => {},
  };
}

/**
 * Tool names as PI declares them in the request's leading system message.
 * Deliberately reads `toolsAdded` only: falling back to `context.tools` would
 * hide a PI change that stops declaring the tool where this contract expects.
 */
export function declaredToolNames(context: any): string[] {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  const system = messages.find((message: any) => message?.role === "system");
  const added = system?.toolsAdded;
  return Array.isArray(added) ? added.map((tool: any) => tool?.name).filter(Boolean) : [];
}

/** The plain text of one message, whatever block shape it carries. */
export function messageText(message: any): string {
  return readMessageText(message)?.text ?? "";
}

/** One readable transcript for "did the model see it" assertions. */
export function transcriptText(context: any): string {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  return JSON.stringify(messages.map((message: any) => ({
    role: message?.role,
    content: typeof message?.content === "string"
      ? message.content
      : Array.isArray(message?.content)
        ? message.content.map((block: any) => block?.text ?? block?.type ?? "").join("")
        : message?.content,
  })));
}

/** Drain one run into an array, for tests that assert on the event order. */
export async function drainEvents(iterable: AsyncIterable<any>): Promise<any[]> {
  const events: any[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

/**
 * Replace the volatile parts of a fixture before comparing, by field name:
 * timestamps, entry ids, the session handle and the temp record path. The
 * comparator then reports a real drift instead of a different temp directory.
 */
function normalizeContractValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key === "timestamp") return "<timestamp>";
    if (key === "cwd" || key === "path" || key === "sessionFile") return "<temp-path>";
    if (key === "id") {
      if (/^ans-[0-9a-f]{32}$/.test(value)) return "<session-handle>";
      if (/^[0-9a-f]{8}$/.test(value)) return "<entry-id>";
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeContractValue(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .map(([entryKey, entry]) => [entryKey, normalizeContractValue(entry, entryKey)]),
    );
  }
  return value;
}

/** Compare two fixtures after normalising the volatile values on both sides. */
export function expectNormalized(label: string, actual: unknown, expected: unknown): void {
  expectSame(label, normalizeContractValue(actual), normalizeContractValue(expected));
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === undefined) return "undefined";
  try { return JSON.stringify(value); } catch { return String(value); }
}

/**
 * The first field that differs, with its path. It walks the projected shapes
 * the tests pass (never a whole PI event), so the report is one line instead of
 * a wall of unchanged data.
 */
function firstDrift(actual: unknown, expected: unknown, path = "$"): string | undefined {
  if (Object.is(actual, expected)) return undefined;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) {
      return path + ": expected " + formatValue(expected) + ", actual " + formatValue(actual);
    }
    if (actual.length !== expected.length) {
      return path + ".length: expected " + expected.length + ", actual " + actual.length;
    }
    for (let index = 0; index < expected.length; index++) {
      const drift = firstDrift(actual[index], expected[index], path + "[" + index + "]");
      if (drift) return drift;
    }
    return undefined;
  }
  if (actual && expected && typeof actual === "object" && typeof expected === "object") {
    const keys = new Set([...Object.keys(expected as object), ...Object.keys(actual as object)]);
    for (const key of keys) {
      const drift = firstDrift((actual as any)[key], (expected as any)[key], path + "." + key);
      if (drift) return drift;
    }
    return undefined;
  }
  return path + ": expected " + formatValue(expected) + ", actual " + formatValue(actual);
}

/** Assert one contract field, reporting the first drift and the installed PI versions. */
export function expectSame(label: string, actual: unknown, expected: unknown): void {
  const drift = firstDrift(actual, expected);
  if (drift) throw new Error(label + ": " + drift + " (" + CONTRACT_PI_VERSIONS + ")");
}

export function expectTrue(label: string, actual: boolean): void {
  expectSame(label, actual, true);
}

export function expectAtLeast(label: string, actual: number, minimum: number): void {
  if (!(actual >= minimum)) {
    throw new Error(label + ": expected >= " + minimum + ", actual " + actual + " (" + CONTRACT_PI_VERSIONS + ")");
  }
}

export function expectIncludes(label: string, haystack: string, needle: string): void {
  if (!haystack.includes(needle)) {
    throw new Error(label + ": expected a value containing " + JSON.stringify(needle) +
      ", actual " + JSON.stringify(haystack.slice(0, 240)) + " (" + CONTRACT_PI_VERSIONS + ")");
  }
}

export function expectMatch(label: string, actual: unknown, pattern: RegExp): void {
  if (typeof actual !== "string" || !pattern.test(actual)) {
    throw new Error(label + ": expected a value matching " + pattern + ", actual " + formatValue(actual) +
      " (" + CONTRACT_PI_VERSIONS + ")");
  }
}
