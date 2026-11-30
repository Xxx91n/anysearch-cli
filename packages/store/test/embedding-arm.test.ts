// guarded optional-embedding arm — when
// @anysearch-cli/embedding is absent from the install closure the vector arm
// degrades to a legal FTS-only state: embedText ≡ null, telemetry reports
// absent:true with zero counters, writes stay fail-open (pendingVectors
// accounting), and nothing throws. cosineSimilarity stays inlined pure math.

import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embedText, embeddingModelId, armTelemetry, cosineSimilarity, setEmbeddingWarn, __setEmbeddingModuleForTest, __importEmbeddingFallbackForTest, __withCacheDirForTest } from "../src/embedding-arm";
import { SqliteSessionStore, readMemoryVectorBacklogFile } from "../src/session-store";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + msg); }
}

const dir = mkdtempSync(join(tmpdir(), "ans-embedding-arm-"));
async function main() {
  // 1. Guard seam — arm forced absent (package not in the install closure).
  __setEmbeddingModuleForTest(null);
  assert((await embedText("hello", "query")) === null, "absent arm => embedText null");
  const tel = await armTelemetry();
  assert(tel.absent === true && tel.loads === 0 && tel.embeds === 0 && tel.failures === 0 && tel.circuitOpen === false,
    "absent telemetry = zero counters + absent flag");
  assert((await embeddingModelId()) === "unavailable", "absent arm => model id unavailable");

  // 2. Write path stays fail-open — adjudicate accepts, embedWrite records pendingVector.
  const store = new SqliteSessionStore(join(dir, "arm.db"));
  const session = await store.createSession("arm-absent");
  const res = await store.adjudicateMemory(session.id, [{
    url: "https://example.com/a", title: "alpha memory", snippet: "embedded or not, the write lands",
    source: "user", evidence: 0.9,
  }]);
  assert(res.length === 1 && (res[0].action === "accept" || res[0].action === "supersede"),
    "write accepted with arm absent");
  const vt = await store.vectorTelemetry();
  assert(vt.absent === true, "store vectorTelemetry reports arm absent");
  assert(vt.pendingVectors === 1 && vt.writes === 0, "absent arm => pendingVector recorded, no vector write");
  assert(vt.embeds === 0 && vt.failures === 0, "absent arm => package telemetry zeros");

  // 3. FTS recall unaffected — FTS-only degrade is functional, not silent.
  await store.append(session.id, { role: "user", content: "alpha memory content" });
  const hits = await store.searchFts5(session.id, "alpha");
  assert(hits.length >= 1, "FTS5 recall works with arm absent");
  store.close();

  // 4. Stub module proves delegation when the arm IS present (no real transformers).
  __setEmbeddingModuleForTest({
    embedText: async () => new Float32Array(384).fill(0.5),
    embeddingTelemetry: () => ({ loads: 1, embeds: 1, failures: 0, circuitOpen: false }),
    EMBEDDING_MODEL_ID: "test-model",
  } as never);
  assert((await embedText("x", "query"))?.length === 384, "present arm delegates embedText");
  assert((await armTelemetry()).absent === false && (await armTelemetry()).embeds === 1, "present arm telemetry passthrough");
  // The identity prefers id@revision (a weights change must read as a new
  // model so stored vectors re-embed); an older package without the helper
  // falls back to the bare id.
  assert((await embeddingModelId()) === "test-model", "older package without embeddingModelIdentity keeps the bare id");
  // A bare-id writer next to an id@revision writer invalidates rows both ways;
  // the notice is emitted once per module identity, not on every call.
  {
    const bareWarnings: string[] = [];
    setEmbeddingWarn((message) => bareWarnings.push(message));
    __setEmbeddingModuleForTest({
      embedText: async () => new Float32Array(384).fill(0.5),
      embeddingTelemetry: () => ({ loads: 1, embeds: 1, failures: 0, circuitOpen: false }),
      EMBEDDING_MODEL_ID: "test-model",
    } as never);
    assert((await embeddingModelId()) === "test-model", "bare id still returned");
    assert((await embeddingModelId()) === "test-model", "second call keeps the bare id");
    assert(bareWarnings.filter((m) => m.includes("裸模型名")).length === 1,
      "the older-copy notice is emitted once per module identity");
    setEmbeddingWarn((message) => process.stderr.write(message));
  }
  __setEmbeddingModuleForTest({
    embedText: async () => new Float32Array(384).fill(0.5),
    embeddingTelemetry: () => ({ loads: 1, embeds: 1, failures: 0, circuitOpen: false }),
    EMBEDDING_MODEL_ID: "test-model",
    embeddingModelIdentity: () => "test-model@rev1",
  } as never);

  // 4b. Memory vectors are claimed by model identity: a stale-model row is
  // invisible to the vector arm and backfill re-embeds it under the current
  // identity; a fresh row keeps serving.
  {
    const claimDb = join(dir, "model-claim.db");
    const s = new SqliteSessionStore(claimDb);
    const sess = await s.createSession("model-claim");
    await s.adjudicateMemory(sess.id, [{
      url: "https://example.com/m", title: "claimed memory", snippet: "vector model claim",
      source: "user", evidence: 0.9,
    }]);
    const cur = await embeddingModelId();
    const probe = new Database(join(dir, "model-claim.db"));
    const modelOf = (memoryId: number): string | undefined => {
      const row = probe.prepare("SELECT model FROM memory_embeddings WHERE memory_id = ?").get(memoryId) as { model?: string } | undefined;
      return row?.model;
    };
    const rowsBefore = probe.prepare("SELECT memory_id AS rowid FROM memory_embeddings").all() as Array<{ rowid: number }>;
    const rowid = rowsBefore[0]?.rowid;
    assert(rowid !== undefined, "stub arm wrote a memory vector");
    assert(modelOf(rowid!) === cur, "the write records the current identity");
    assert(readMemoryVectorBacklogFile(claimDb, cur) === 0, "a fresh row leaves no memory-vector backlog");
    // Simulate an old-weights row: same embedding, older identity. FTS can
    // still surface the row (that arm never looked at vectors); what must go
    // is its vector provenance.
    probe.prepare("UPDATE memory_embeddings SET model = ? WHERE memory_id = ?").run("test-model@older", rowid!);
    assert((readMemoryVectorBacklogFile(claimDb, cur) ?? 0) >= 1,
      "the doctor backlog counts a stale-model row (and clears only after a backfill)");
    const staleHits = await s.searchMemory("claimed memory");
    const staleHit = staleHits.find((h) => h.rowid === rowid);
    assert(staleHit === undefined || staleHit.arms?.includes("vector") !== true,
      "a stale-model vector is not claimed by the vector arm (arms: " + JSON.stringify(staleHit?.arms) + ")");
    const back = await s.backfillEmbeddings(false);
    assert(back.embedded >= 1, "backfill re-embeds the stale-model row (got " + JSON.stringify(back) + ")");
    assert(modelOf(rowid!) === cur, "backfill rewrites the row under the current identity");
    assert(readMemoryVectorBacklogFile(claimDb, cur) === 0, "the backlog clears after one backfill run");
    const freshHits = await s.searchMemory("claimed memory");
    const freshHit = freshHits.find((h) => h.rowid === rowid);
    assert(freshHit?.arms?.includes("vector") === true,
      "the re-embedded row is claimed by the vector arm again (arms: " + JSON.stringify(freshHit?.arms) + ")");
    probe.close();
    s.close();
  }

  // 5.: sibling-root fallback — pnpm-style isolated global
  // node_modules roots. <tmp>/global/v11/<hashA>/node_modules/@anysearch-cli/cli
  // holds the invoked entry; <hashB>/node_modules/@anysearch-cli/embedding is the
  // sibling package that bare-specifier resolution cannot reach.
  const g = join(dir, "global", "v11");
  const cliDist = join(g, "aaaaaaaa", "node_modules", "@anysearch-cli", "cli", "dist");
  const embDir = join(g, "bbbbbbbb", "node_modules", "@anysearch-cli", "embedding");
  mkdirSync(cliDist, { recursive: true });
  mkdirSync(join(embDir, "dist"), { recursive: true });
  writeFileSync(join(cliDist, "index.js"), "// cli entry (argv[1] anchor)");
  writeFileSync(join(embDir, "package.json"), JSON.stringify({
    name: "@anysearch-cli/embedding", version: "0.0.6", type: "module",
    exports: { ".": "./dist/index.js" },
  }));
  writeFileSync(join(embDir, "dist", "index.js"),
    'export const EMBEDDING_MODEL_ID = "stub-e5";\n' +
    'export function embedText() { return Promise.resolve(new Float32Array(3).fill(1)); }\n' +
    'export function embeddingTelemetry() { return { loads: 1, embeds: 1, failures: 0, circuitOpen: false }; }\n' +
    'export function cosineSimilarity() { return 1; }\n');
  const fb = await __importEmbeddingFallbackForTest([join(cliDist, "index.js")]);
  assert(fb !== null && (fb.EMBEDDING_MODEL_ID as string) === "stub-e5",
    "sibling-root fallback resolves the stub embedding package");
  // Negative: an anchor with no embedding in its ancestor chain must not return
  // the stub (a real embedding elsewhere on this box is a legal resolve — the
  // contract is 'any reachable copy', never 'the stub specifically').
  const fb2 = await __importEmbeddingFallbackForTest([join(dir, "lonely", "index.js")]);
  assert(fb2 === null || (fb2.EMBEDDING_MODEL_ID as string) !== "stub-e5",
    "empty anchor does not resolve the synthetic stub");

  // 5b. a resolved-but-broken sibling copy must stay absent,
  // not throw — and must not veto the next candidate. "00000000" sorts
  // before "bbbbbbbb" in the child-dir scan, so the broken copy is hit first.
  const brokenDir = join(g, "00000000", "node_modules", "@anysearch-cli", "embedding");
  mkdirSync(join(brokenDir, "dist"), { recursive: true });
  writeFileSync(join(brokenDir, "package.json"), JSON.stringify({
    name: "@anysearch-cli/embedding", version: "0.0.6", type: "module",
    exports: { ".": "./dist/index.js" },
  }));
  writeFileSync(join(brokenDir, "dist", "index.js"), 'throw new Error("corrupt dist");\n');
  const fb3 = await __importEmbeddingFallbackForTest([join(cliDist, "index.js")]);
  assert(fb3 !== null && (fb3.EMBEDDING_MODEL_ID as string) === "stub-e5",
    "broken sibling skipped — fallback continues to the healthy copy");
  // Broken-only layout: no healthy sibling anywhere — resolves null, never throws.
  const bw = join(dir, "broken-world", "v11");
  const bwCli = join(bw, "dddddddd", "node_modules", "@anysearch-cli", "cli", "dist");
  const bwEmb = join(bw, "cccccccc", "node_modules", "@anysearch-cli", "embedding");
  mkdirSync(bwCli, { recursive: true });
  mkdirSync(join(bwEmb, "dist"), { recursive: true });
  writeFileSync(join(bwCli, "index.js"), "// cli entry (anchor)");
  writeFileSync(join(bwEmb, "package.json"), JSON.stringify({
    name: "@anysearch-cli/embedding", version: "0.0.6", type: "module",
    exports: { ".": "./dist/index.js" },
  }));
  writeFileSync(join(bwEmb, "dist", "index.js"), 'throw new Error("corrupt dist");\n');
  const fb4 = await __importEmbeddingFallbackForTest([join(bwCli, "index.js")]);
  assert(fb4 === null || (fb4.EMBEDDING_MODEL_ID as string) !== "stub-e5",
    "broken-only layout stays absent — no throw (a real copy elsewhere is legal)");

  // 6b. Cache-dir contract — a copy of the package old enough to lack the
  // setter must report itself, not silently download models to its own default.
  {
    const said: string[] = [];
    setEmbeddingWarn((m) => said.push(m));
    const oldCopy = { embedText: async () => null } as never;
    __withCacheDirForTest(oldCopy);
    assert(said.length === 1 && said[0].includes("不支持指定缓存目录"),
      "a copy without setModelCacheDir reports itself");

    let handedOver = "";
    const matching = {
      embedText: async () => null,
      setModelCacheDir: (dirIn: string) => { handedOver = dirIn; },
    } as never;
    __withCacheDirForTest(matching);
    assert(handedOver.endsWith("models"), "a matching copy is handed the layout's model cache dir");
    assert(said.length === 1, "a matching copy says nothing");
    setEmbeddingWarn((m) => process.stderr.write(m));
  }

  // 6. cosineSimilarity — inlined pure math, no package dependency.
  const a = new Float32Array([1, 0, 0]);
  assert(cosineSimilarity(a, a) === 1, "cosine identical = 1");
  assert(cosineSimilarity(a, new Float32Array([0, 1, 0])) === 0, "cosine orthogonal = 0");
  assert(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 9])) === 1, "cosine uses min length");
}

main().then(() => {
  __setEmbeddingModuleForTest("auto");
  rmSync(dir, { recursive: true, force: true });
  console.log("--- embedding-arm tests: " + passed + " passed, " + failed + " failed ---");
  process.exit(failed > 0 ? 1 : 0);
}).catch((e) => {
  __setEmbeddingModuleForTest("auto");
  rmSync(dir, { recursive: true, force: true });
  console.error("embedding-arm test crashed: " + (e?.stack ?? e));
  process.exit(1);
});
