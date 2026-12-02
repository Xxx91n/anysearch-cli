// One construction seam for runtime tests. The default bag is the
// no-memory, unmetered, no-session runtime; a test overrides only the pocket it
// is about. Real sqlite stays real — this changes the scaffolding, not the
// object under test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "@anysearch-cli/store";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import {
  PiAgentRuntime,
  type PiAgentRuntimeOptions,
} from "../../src/pi-runtime";
import type { DomainConfigPort, RetrieverPort } from "../../src/ports";

const runtimeCwd = mkdtempSync(join(tmpdir(), "ans-runtime-cwd-"));
process.on("exit", () => {
  try { rmSync(runtimeCwd, { recursive: true, force: true }); } catch { /* best-effort */ }
});

export function makeDomain(overrides: Partial<DomainConfigPort> = {}): DomainConfigPort {
  return {
    sources: { enabled: [] },
    prompts: [],
    skills: { active: ["search"] },
    hooks: { toolWhitelist: ["search", "fetch"] },
    rag: { adapter: "none" },
    ...overrides,
  };
}

const noopRetriever: RetrieverPort = {
  async search(): Promise<FusedEnvelope> {
    return {
      results: [],
      answers: [],
      metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 0, outcome: "answer" },
    };
  },
};

/** One `done`-only stream; tests override it when they need turns. */
export function makeStream() {
  const message = {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    usage: { input: 0, output: 0, totalTokens: 0 },
    timestamp: Date.now(),
  };
  return (_model: unknown, _context: unknown, _options?: unknown) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "done", message, partial: message };
    },
    result: async () => message,
  });
}

export type RuntimeOverrides =
  & Partial<Pick<PiAgentRuntimeOptions, "session" | "budget" | "human">>
  & {
    host?: Partial<PiAgentRuntimeOptions["host"]>;
    domain?: Partial<PiAgentRuntimeOptions["domain"]>;
    model?: Partial<PiAgentRuntimeOptions["model"]>;
    retrieval?: Partial<PiAgentRuntimeOptions["retrieval"]>;
    run?: Partial<PiAgentRuntimeOptions["run"]>;
  };

export function makeRuntime(overrides: RuntimeOverrides = {}): PiAgentRuntime {
  const { host, domain, model, retrieval, session, budget, human, run } = overrides;
  return new PiAgentRuntime({
    host: { ...host, cwd: host?.cwd ?? runtimeCwd, env: host?.env ?? {} },
    domain: { ...domain, config: domain?.config ?? makeDomain() },
    model: { ...model, model: model?.model ?? { id: "test" }, stream: model?.stream ?? makeStream() },
    retrieval: { ...retrieval, retriever: retrieval?.retriever ?? noopRetriever },
    session: session ?? { kind: "none" },
    budget: budget ?? { kind: "unmetered" },
    ...(human ? { human } : {}),
    run: { includeAnswer: false, ...run },
  });
}

/** A real sqlite store in its own temp dir, cleaned up together. */
export function makeStore(prefix = "ans-kernel-runtime-"): {
  store: SqliteSessionStore;
  dir: string;
  close: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = new SqliteSessionStore(join(dir, "test.db"));
  return {
    store,
    dir,
    close() {
      try { store.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}
