// vector semantic arm — local embedding via transformers.js.
// Model: Xenova/multilingual-e5-small (q8), 384-dim, Chinese+English (C-MTEB zh 59.95).
// Lazy pipeline singleton + circuit breaker (n=3 consecutive failures, shared write/read).
// Fail-open everywhere: embedding never blocks a write or a recall.

import { join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import Module from "node:module";

// Transformers.js loads lazily inside getExtractor(): (a) tsup CJS bundles crash
// when native/ESM deps are statically bundled; (b) fail-open: unresolved package = arm absent.
type TransformersModule = typeof import("@huggingface/transformers");
let transformersPromise: Promise<TransformersModule> | null = null;
let envConfigured = false;

// transformers@4.3.x still ships transformers.node.cjs with
// require("onnxruntime-common") as an UNDECLARED external — npm's flat hoisting
// masks it; pnpm's isolated per-package scopes expose it (spike: pnpm-global
// arm failed "Cannot find module 'onnxruntime-common'"). Two moves repair it
// without upstream surgery: (a) we declare onnxruntime-common@1.30.0 ourselves
// (optionalDependencies — matches the onnxruntime-node@1.30.0 exact pin in
// transformers 4.3.x); (b) a scoped _resolveFilename patch — only that
// specifier, only from @huggingface/transformers parents — aliases the miss to
// our copy. The require() entry (transformers.node.cjs) is what the patch can
// reach; the .mjs path uses the ESM resolver which cannot be scoped without
// loader hooks. Patch is process-global but idempotent + single-callsite.
// Bump rule: if the new manifest declares onnxruntime-common, delete the
// optionalDependency named onnxruntime-common, this patch and the block above,
// its call in loadTransformers, guard (b) in transformers-ghost-dep.test.ts
// (with transformersEntry, effectiveOrtCommonVersion and the existsSync import;
// keep guard (a)), plus Module, ResolveFilename and resolverPatched.
// If it still does not declare it, re-pin onnxruntime-common to the
// onnxruntime-node version the new transformers pins.
type ResolveFilename = (request: string, parent: { filename?: string } | undefined, ...rest: unknown[]) => string;
const selfRequire = createRequire(import.meta.url);
let resolverPatched = false;
function patchOnnxruntimeCommonResolve(): void {
  if (resolverPatched) return;
  resolverPatched = true;
  const M = Module as unknown as { _resolveFilename: ResolveFilename };
  const orig = M._resolveFilename;
  M._resolveFilename = function (this: unknown, request: string, parent: { filename?: string } | undefined, ...rest: unknown[]): string {
    // Windows parents use backslashes — normalize before the scope check.
    if (request === "onnxruntime-common" && typeof parent?.filename === "string" && parent.filename.replace(/\\/g, "/").includes("@huggingface/transformers")) {
      try { return orig.call(this, request, parent, ...rest); }
      catch { return selfRequire.resolve("onnxruntime-common"); }
    }
    return orig.call(this, request, parent, ...rest);
  };
}

function loadTransformers(): Promise<TransformersModule> {
  if (!transformersPromise) {
    patchOnnxruntimeCommonResolve();
    transformersPromise = Promise.resolve().then(() => selfRequire("@huggingface/transformers") as TransformersModule);
  }
  return transformersPromise;
}
// The product's layout root is decided in @anysearch-cli/store's ans-paths.ts
// (#323). This package is a zero-dependency leaf that the store loads
// dynamically, so it cannot import that module: the caller hands the directory
// in with `setModelCacheDir` before the first embed. The literal below is only
// the standalone default for using this package on its own.
let modelCacheDirOverride: string | undefined;

/**
 * Point the model cache at the product's layout root.
 *
 * Must be called before the first embed. `configureEnv` runs once, so a later
 * call changes nothing and does not report that — the directory is already in
 * use. `ANS_MODEL_CACHE` still wins over it.
 */
export function setModelCacheDir(dir: string): void {
  modelCacheDirOverride = dir;
}

// Design: the cache override is ANS_MODEL_CACHE, not ANYSEARCH_MODEL_CACHE — #323
// kept the old env var name unchanged, but the rename map (#1068/#1078/#1080)
// aligns the one data-path env var with the ANS_* prefix used by the layout root
// and the other data files. The old name is ignored silently, with no fallback:
// dev stage, no users to keep compatible.
function configureEnv(mod: TransformersModule): void {
  if (envConfigured) return;
  mod.env.cacheDir = process.env.ANS_MODEL_CACHE ?? modelCacheDirOverride ?? join(homedir(), ".ans", "models");
  envConfigured = true;
}

export type EmbedRole = "query" | "passage";

export const EMBEDDING_MODEL_ID = "Xenova/multilingual-e5-small";
// Pin the weights to a commit: a branch name would let an upstream force-push
// change what this process downloads and executes, outside the domain
// allowlist (that gate covers page reads, not model pulls). transformers.js
// keys its FS cache by revision, so the first run after a pin change needs the
// network; until then the vector arm stays empty and search is keyword-only.
export const EMBEDDING_MODEL_REVISION = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
// The identity recorded per vector row: id@revision. A pin change reads as a
// new model: block vectors and memory_embeddings are re-embedded by the next
// backfill. The semantic arm has no model column and still mixes revisions.
export function embeddingModelIdentity(): string {
  return EMBEDDING_MODEL_ID + "@" + EMBEDDING_MODEL_REVISION;
}

const CB_THRESHOLD = 3;
// Test seam: assert model id and revision reach the pipeline without loading it.
type PipelineFn = (task: string, model: string, opts: Record<string, unknown>) => Promise<unknown>;
let testPipeline: PipelineFn | null = null;

function pipelineCall(pipeline: PipelineFn): Promise<unknown> {
  return pipeline("feature-extraction", EMBEDDING_MODEL_ID, { dtype: "q8", revision: EMBEDDING_MODEL_REVISION });
}

type ExtractorFn = (input: string, opts: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array }>;

let extractorPromise: Promise<unknown> | null = null;
let testExtractor: ExtractorFn | null = null; // test seam (__setExtractorForTest)
let consecutiveFailures = 0;
let circuitOpen = false;
let loads = 0;
let embeds = 0;
let failures = 0;

export interface EmbeddingTelemetry {
  loads: number;
  embeds: number;
  failures: number;
  circuitOpen: boolean;
}

export function embeddingTelemetry(): EmbeddingTelemetry {
  return { loads, embeds, failures, circuitOpen };
}

async function getExtractor(): Promise<ExtractorFn> {
  // Both test seams must return before the real load: otherwise the stub is
  // bypassed and getExtractor() downloads the model.
  if (testExtractor) return testExtractor;
  if (testPipeline) return pipelineCall(testPipeline) as unknown as ExtractorFn;
  if (!extractorPromise) {
    loads++;
    extractorPromise = loadTransformers().then((mod) => {
      configureEnv(mod);
      return pipelineCall(mod.pipeline.bind(mod) as unknown as PipelineFn);
    });
  }
  return (await extractorPromise) as unknown as ExtractorFn;
}

// embedText returns a normalized 384-dim vector, or null when unavailable
// (circuit open / model load failure / empty input). Role adds the e5 prefix.
export async function embedText(text: string, role: EmbedRole): Promise<Float32Array | null> {
  if (circuitOpen) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const ext = await getExtractor();
    const prefixed = (role === "query" ? "query: " : "passage: ") + trimmed;
    const out = await ext(prefixed, { pooling: "mean", normalize: true });
    consecutiveFailures = 0;
    embeds++;
    return new Float32Array(out.data);
  } catch {
    failures++;
    consecutiveFailures++;
    extractorPromise = null; // never cache a rejected pipeline promise
    if (consecutiveFailures >= CB_THRESHOLD) circuitOpen = true;
    return null;
  }
}

// Cosine similarity over Float32Array vectors (embeddings are L2-normalized, so this is a dot product).
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

// ponytail: test-only hooks. Not part of the public contract.
/** Run the one-time env configuration against a stand-in module. */
export function __configureEnvForTest(mod: { env: { cacheDir?: string } }): void {
  configureEnv(mod as unknown as TransformersModule);
}
export function __setPipelineForTest(fn: PipelineFn | null): void {
  testPipeline = fn;
}
export function __setExtractorForTest(fn: ExtractorFn | null): void {
  testExtractor = fn;
}
export function __resetEmbeddingState(): void {
  testPipeline = null;
  testExtractor = null;
  extractorPromise = null;
  transformersPromise = null;
  envConfigured = false;
  modelCacheDirOverride = undefined;
  consecutiveFailures = 0;
  circuitOpen = false;
  loads = 0;
  embeds = 0;
  failures = 0;
}
