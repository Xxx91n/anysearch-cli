// +: the DEFAULT suite is fully stubbed and offline-hermetic.
// The real-model (network) path lives in test/online/embedding.online.ts, which the default
// `test` glob (**/*.test.ts|mjs) deliberately does NOT match - see package.json test:online.
import assert from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  embedText,
  cosineSimilarity,
  embeddingTelemetry,
  embeddingModelIdentity,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_REVISION,
  __setExtractorForTest,
  __setPipelineForTest,
  __resetEmbeddingState,
  __configureEnvForTest,
  setModelCacheDir,
} from "../src/index";

// Deterministic stub extractor: FNV-1a hash per dimension -> L2-normalized unit vector.
// These assertions target WRAPPER logic (role prefixing, the normalize/pooling contract,
// the circuit breaker, telemetry, fail-open) - not model fidelity. The stub derives its
// vector FROM the input, so if the wrapper ever stopped prefixing the role, test 2 would
// fail rather than pass vacuously.
async function stubExtractor(
  input: string,
  _opts: { pooling: string; normalize: boolean }
): Promise<{ data: Float32Array }> {
  void _opts;
  const DIM = 8;
  const v = new Float32Array(DIM);
  for (let d = 0; d < DIM; d++) {
    let h = (2166136261 ^ Math.imul(d + 1, 16777619)) >>> 0;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    v[d] = (h / 4294967295) * 2 - 1;
  }
  let norm = 0;
  for (let d = 0; d < DIM; d++) norm += v[d] * v[d];
  norm = Math.sqrt(norm) || 1;
  for (let d = 0; d < DIM; d++) v[d] /= norm;
  return { data: v };
}

// The pin must actually reach transformers.js: a stubbed pipeline asserts the
// model id and the revision argument, so removing the revision (or the
// argument ceasing to be passed) turns the default suite red.
async function pipelinePinTest(): Promise<void> {
  __resetEmbeddingState();
  let seenTask = "";
  let seenModel = "";
  let seenOpts: Record<string, unknown> = {};
  __setPipelineForTest(async (task, model, opts) => {
    seenTask = task;
    seenModel = model;
    seenOpts = opts;
    return stubExtractor;
  });
  const v = await embedText("pin check", "passage");
  assert.ok(v, "stubbed pipeline must produce a vector");
  assert.strictEqual(seenTask, "feature-extraction");
  assert.strictEqual(seenModel, EMBEDDING_MODEL_ID);
  assert.strictEqual(seenOpts.dtype, "q8");
  assert.strictEqual(seenOpts.revision, EMBEDDING_MODEL_REVISION,
    "pipeline must be called with the pinned revision");
  assert.strictEqual(embeddingModelIdentity(), EMBEDDING_MODEL_ID + "@" + EMBEDDING_MODEL_REVISION,
    "identity is id@revision");
  __setPipelineForTest(null);
}

async function main(): Promise<void> {
  await pipelinePinTest();
  __resetEmbeddingState();
  __setExtractorForTest(stubExtractor);

  // 1. deterministic: same input -> same vector (cosine == 1)
  const a = await embedText("passage filler", "passage");
  const b = await embedText("passage filler", "passage");
  assert.ok(a && b, "embedder must produce vectors");
  assert.ok(cosineSimilarity(a, b) > 1 - 1e-6, "same input must give same vector");

  // 2. role prefix changes the vector (wrapper prefixes query:/passage: before the extractor)
  const q = await embedText("same body", "query");
  const p = await embedText("same body", "passage");
  assert.ok(q && p);
  assert.ok(cosineSimilarity(q, p) < 0.999999, "query/passage prefixes must differ");

  // 3. empty input -> null, no failure counted (wrapper short-circuit, extractor untouched)
  const before = embeddingTelemetry().failures;
  assert.strictEqual(await embedText("   ", "passage"), null);
  assert.strictEqual(embeddingTelemetry().failures, before);

  // 4. circuit breaker: 3 consecutive failures open the circuit; further calls are free nulls
  __resetEmbeddingState();
  __setExtractorForTest(async () => { throw new Error("boom"); });
  await embedText("x", "passage");
  await embedText("x", "passage");
  await embedText("x", "passage");
  let tel = embeddingTelemetry();
  assert.strictEqual(tel.circuitOpen, true, "circuit must open after 3 failures");
  assert.strictEqual(tel.failures, 3);
  await embedText("x", "passage"); // circuit open: no new failure recorded
  tel = embeddingTelemetry();
  assert.strictEqual(tel.failures, 3, "open circuit must not invoke extractor");

  // 5. recovery: single success resets the failure streak
  __resetEmbeddingState();
  __setExtractorForTest(async () => { throw new Error("boom"); });
  await embedText("x", "passage");
  __setExtractorForTest(async (input) => { void input; return { data: new Float32Array([1, 0]) }; });
  const r = await embedText("x", "passage");
  assert.ok(r instanceof Float32Array, "healthy extractor returns a vector");

  // 6. the product's layout root reaches the model cache, and the explicit
  //    env var still wins over it; the old ANYSEARCH_MODEL_CACHE name is ignored
  __resetEmbeddingState();
  delete process.env.ANS_MODEL_CACHE;
  delete process.env.ANYSEARCH_MODEL_CACHE;
  setModelCacheDir("/layout/root/models");
  const envStub: { env: { cacheDir?: string } } = { env: {} };
  __configureEnvForTest(envStub);
  assert.strictEqual(envStub.env.cacheDir, "/layout/root/models",
    "the handed-in layout root must become the model cache dir");

  __resetEmbeddingState();
  process.env.ANS_MODEL_CACHE = "/explicit/models";
  setModelCacheDir("/layout/root/models");
  const envStub2: { env: { cacheDir?: string } } = { env: {} };
  __configureEnvForTest(envStub2);
  assert.strictEqual(envStub2.env.cacheDir, "/explicit/models",
    "ANS_MODEL_CACHE must win over the layout root");
  delete process.env.ANS_MODEL_CACHE;

  __resetEmbeddingState();
  process.env.ANYSEARCH_MODEL_CACHE = "/old/models";
  const envStub3: { env: { cacheDir?: string } } = { env: {} };
  __configureEnvForTest(envStub3);
  assert.strictEqual(envStub3.env.cacheDir, join(homedir(), ".ans", "models"),
    "ANYSEARCH_MODEL_CACHE must be ignored, with no fallback");
  delete process.env.ANYSEARCH_MODEL_CACHE;

  __resetEmbeddingState();
  console.log("embedding.test: all assertions passed (stubbed, offline-hermetic)");
}

main().catch((e) => { console.error(e); process.exit(1); });
