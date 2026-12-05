// Shared scaffolding for the PI contract group (#910).
//
// The tests in this group lock the PI behaviour and data shapes anysearch
// really consumes. The AgentSession, its JSONL record, the extension event
// payloads and the tool registry are the REAL pi-coding-agent objects; only the
// network and the model reply are scripted. Nothing here snapshots PI
// internals: every contract asserts the fields a consumer reads, and a mismatch
// reports the FIRST drift with expected/actual.
//
// Upgrade rerun: point the PI pins at the candidate, install with the frozen
// lockfile, then run the same files. The failure message names the pin this
// tree declares, so a candidate run is distinguishable from a pinned run.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentSession,
  ExtensionFactory,
  InlineExtension,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { loadPiCodingAgent } from "../../src/pi-sdk";

type Sdk = Awaited<ReturnType<typeof loadPiCodingAgent>>;

export const CONTRACT_PROVIDER = "anysearch-contract";

/** The pin this tree declares. A candidate branch changes the manifest, and a failure says which pin produced it. */
export const CONTRACT_PI_PIN: string = (() => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return manifest.dependencies?.["@earendil-works/pi-coding-agent"] ?? "unpinned";
})();

export interface ContractProviderCall {
  model: any;
  context: any;
  options: any;
}

export interface ContractHarnessOptions {
  /** The anysearch session key. Persistent fixtures use it as the PI session id. */
  sessionId?: string;
  /** Write a real JSONL record. The record test is the only caller that needs one. */
  persist?: boolean;
  /** Directory for the record. Defaults to `<cwd>/pi-sessions` when persistent. */
  sessionDir?: string;
  modelId?: string;
  api?: string;
  /** The key PI resolves for the synthetic provider. Only the auth bridge reads it. */
  apiKey?: string;
  contextWindow?: number;
  maxTokens?: number;
  tools?: AgentTool[];
  toolNames?: string[];
  extension?: ExtensionFactory;
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
  systemPrompt?: string;
  /** Scripted provider. Receives exactly the arguments PI passed to streamSimple. */
  stream: (model: any, context: any, options: any) => any;
}

export interface ContractHarness {
  sdk: Sdk;
  session: AgentSession;
  sessionManager: SessionManager;
  calls: ContractProviderCall[];
  modelRuntime: any;
  cwd: string;
  cleanup: () => void;
}

/**
 * Build one real AgentSession with a scripted provider. This mirrors the
 * production wiring in `PiAgentRuntime` closely enough that the contract is
 * about PI, not about a locally invented look-alike.
 */
export async function createContractHarness(options: ContractHarnessOptions): Promise<ContractHarness> {
  const cwd = mkdtempSync(join(tmpdir(), "ans-pi-contract-"));
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir, { recursive: true });

  const sdk = await loadPiCodingAgent();
  const calls: ContractProviderCall[] = [];
  const modelRuntime = await sdk.ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const modelId = options.modelId ?? "contract-model";
  const api: any = options.api ?? "openai-completions";
  modelRuntime.registerProvider(CONTRACT_PROVIDER, {
    name: "AnySearch contract probe",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: options.apiKey ?? "contract-provider-key",
    api,
    models: [{
      id: modelId,
      name: modelId,
      api,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: options.contextWindow ?? 200_000,
      maxTokens: options.maxTokens ?? 4096,
    }],
    streamSimple: (model: any, context: any, streamOptions: any) => {
      calls.push({ model, context, options: streamOptions });
      return options.stream(model, context, streamOptions);
    },
  });
  const model = modelRuntime.getModel(CONTRACT_PROVIDER, modelId);
  if (!model) throw new Error("the synthetic provider did not expose " + modelId);

  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: {
      enabled: options.compaction?.enabled ?? true,
      reserveTokens: options.compaction?.reserveTokens ?? 16384,
      keepRecentTokens: options.compaction?.keepRecentTokens ?? 20000,
    },
  });
  const sessionDir = options.persist ? (options.sessionDir ?? join(cwd, "pi-sessions")) : undefined;
  const sessionOptions = options.sessionId ? { id: options.sessionId } : undefined;
  const sessionManager = options.persist
    ? sdk.SessionManager.create(cwd, sessionDir, sessionOptions)
    : sdk.SessionManager.inMemory(cwd, sessionOptions);

  const extensionFactories: InlineExtension[] = options.extension
    ? [{ name: "contract-probe", factory: options.extension }]
    : [];
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPrompt: options.systemPrompt ?? "PI contract probe: answer briefly.",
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
    modelRuntime,
    cwd,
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
    model: "contract-model",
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

/** The `error` terminal shape PI reads: a failed turn that must not look like an answer. */
export function contractErrorStream(marker: string, usage?: any): any {
  const error = {
    ...contractReply("", { usage }),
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

/** Tool names as PI declares them in the request's leading system message. */
export function declaredToolNames(context: any): string[] {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  const system = messages.find((message: any) => message?.role === "system");
  const added = system?.toolsAdded;
  if (Array.isArray(added)) return added.map((tool: any) => tool?.name).filter(Boolean);
  return Array.isArray(context?.tools) ? context.tools.map((tool: any) => tool?.name) : [];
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
export function firstDrift(actual: unknown, expected: unknown, path = "$"): string | undefined {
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

/** Assert one contract field, reporting the first drift and the pin it ran under. */
export function expectSame(label: string, actual: unknown, expected: unknown): void {
  const drift = firstDrift(actual, expected);
  if (drift) throw new Error(label + ": " + drift + " (PI " + CONTRACT_PI_PIN + ")");
}

export function expectTrue(label: string, actual: boolean, expected = true): void {
  expectSame(label, actual, expected);
}

export function expectMatch(label: string, actual: unknown, pattern: RegExp): void {
  if (typeof actual !== "string" || !pattern.test(actual)) {
    throw new Error(label + ": expected a value matching " + pattern + ", actual " + formatValue(actual) +
      " (PI " + CONTRACT_PI_PIN + ")");
  }
}
