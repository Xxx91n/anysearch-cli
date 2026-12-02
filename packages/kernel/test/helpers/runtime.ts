// #775: one construction seam for runtime tests. The default bag is the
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
  async search(q) {
    // No results is a complete envelope for a construction-only test.
    return { query: q.query, mode: q.mode ?? "fast", results: [] } as unknown as FusedEnvelope;
  },
};

function defaultStream() {
  const message = {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "done", message, partial: message };
    },
    result: async () => message,
  };
}

export type RuntimeOverrides =
  & Partial<Pick<PiAgentRuntimeOptions, "session" | "budget" | "human" | "run" | "interactive" | "confirmFetchTrust">>
  & {
    host?: Partial<PiAgentRuntimeOptions["host"]>;
    domain?: Partial<PiAgentRuntimeOptions["domain"]>;
    model?: Partial<PiAgentRuntimeOptions["model"]>;
    retrieval?: Partial<PiAgentRuntimeOptions["retrieval"]>;
  };

export function makeRuntime(overrides: RuntimeOverrides = {}): PiAgentRuntime {
  const { host, domain, model, retrieval, session, budget, human, run, interactive, confirmFetchTrust } = overrides;
  return new PiAgentRuntime({
    host: { cwd: process.cwd(), env: process.env, ...host },
    domain: { config: makeDomain(), ...domain },
    model: { model: { id: "test" }, stream: defaultStream(), ...model },
    retrieval: { retriever: noopRetriever, ...retrieval },
    session: session ?? { kind: "none" },
    budget: budget ?? { kind: "unmetered" },
    ...(human ? { human } : {}),
    ...(run ? { run } : {}),
    ...(interactive !== undefined ? { interactive } : {}),
    ...(confirmFetchTrust ? { confirmFetchTrust } : {}),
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
