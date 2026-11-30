// @anysearch-cli/embedding is an OPTIONAL PEER (peerDependencies +
// peerDependenciesMeta.optional). If it is not installed, embedText returns null,
// telemetry reads all-zero with absent:true, and every caller falls back to the
// FTS-only path — a legal state, not an error. Nothing throws: loadEmbedding
// catches a failed import and answers null, and importEmbeddingFallback guards
// each candidate copy the same way. consolidate dedup degrades to jaccard-only
// (decideOp null-cos branch, THETA_JAC=0.80) when this arm is absent — see
// packages/store/src/consolidate.ts.
//
// cosineSimilarity is pure math — inlined here (dot product over L2-normalized
// vectors) so scoring never statically depends on the optional package.

import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ansModelCacheDir } from "./ans-paths.js";

// The optional peer can be an older installed copy that lacks
// embeddingModelIdentity; the runtime check in embeddingModelId bridges that
// and warns once, because a bare-id writer and an id@revision writer sharing
// one DB would keep invalidating each other's rows.
type EmbeddingModule = typeof import("@anysearch-cli/embedding") & { embeddingModelIdentity?: () => string };

let modPromise: Promise<EmbeddingModule | null> | undefined;
let forced: EmbeddingModule | null | undefined; // test seam (__setEmbeddingModuleForTest)

/** Where the load-time notices go; `setEmbeddingWarn` replaces it. */
let warnSink: (message: string) => void = (message) => process.stderr.write(message);
let warnedBareModelId = false;

/** Replace the sink for load-time notices (a host that owns its logging). */
export function setEmbeddingWarn(warn: (message: string) => void): void {
  warnSink = warn;
}

/**
 * Hand the embedding package the product's model cache directory.
 *
 * The directory is defined here rather than there: that package is a
 * zero-dependency leaf and cannot import ans-paths, so a second literal would be
 * a second answer to "where is the cache".
 */
function withCacheDir(m: EmbeddingModule): EmbeddingModule {
  // `?.` would make this silently optional. `importEmbeddingFallback` can find a
  // copy in another install tree, and an old copy without the setter would
  // download models into its own default directory with `ans doctor` showing
  // nothing wrong, so the mismatch is reported instead.
  if (typeof m.setModelCacheDir !== "function") {
    warnSink(
      "[anysearch] 这个 embedding 副本不支持指定缓存目录，模型会下到它自己的默认位置" +
      "（配了 ANYSEARCH_MODEL_CACHE 时按那个来）。装一个匹配的版本可以消掉这条。\n",
    );
    return m;
  }
  m.setModelCacheDir(ansModelCacheDir());
  return m;
}

function loadEmbedding(): Promise<EmbeddingModule | null> {
  if (forced !== undefined) return Promise.resolve(forced);
  if (!modPromise) {
    modPromise = (async () => {
      try {
        return withCacheDir(await import("@anysearch-cli/embedding"));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException | undefined)?.code;
        // only a NOT-FOUND falls through to sibling-root
        // probing — a present-but-broken package stays absent (fail-open),
        // never masked by a stray copy elsewhere on disk.
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
          return await importEmbeddingFallback();
        }
        return null;
      }
    })();
  }
  return modPromise;
}

// sibling-root fallback for isolated global layouts.
// pnpm add -g installs each top-level package in its own
// <prefix>/global/v11/<hash>/node_modules tree — the embedding package exists
// on disk but is unreachable by bare-specifier resolution from the cli's tree
// (npm's flat shared node_modules resolves it; npm arm green in the spike
// transcript). When the plain import misses, anchor at the invoked entry
// (argv[1] — the bin shim target preserves the install-layout path) and at
// this module, then walk ancestors: each level tries a normal require-resolve
// (covers ancestor node_modules, incl. npm flat layouts) followed by a scan of
// child */node_modules roots (covers pnpm's sibling hash dirs).
function embeddingAnchorFiles(): string[] {
  const files: string[] = [];
  if (process.argv[1]) files.push(resolvePath(process.argv[1]));
  try { files.push(fileURLToPath(import.meta.url)); } catch { /* CJS bundle: import.meta empty */ }
  try { if (typeof __filename !== "undefined") files.push(__filename); } catch { /* ESM: no __filename */ }
  return files;
}

function resolveEmbeddingFrom(dir: string): string | undefined {
  try { return createRequire(join(dir, "__anchor__.cjs")).resolve("@anysearch-cli/embedding"); }
  catch { return undefined; }
}

function childDirNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return []; }
}

async function importEmbeddingFallback(anchors: string[] = embeddingAnchorFiles()): Promise<EmbeddingModule | null> {
  // a resolved-but-broken copy (truncated dist, missing chunk,
  // top-level throw) must stay absent, not throw — an unguarded rejection
  // would poison modPromise for the process lifetime and veto every caller's
  // null-degrade contract. Each candidate is guarded so a bad copy also
  // cannot veto the remaining anchors/candidates.
  const tryImport = async (resolved: string | undefined): Promise<EmbeddingModule | null> => {
    if (!resolved) return null;
    try {
      return withCacheDir((await import(pathToFileURL(resolved).href)) as EmbeddingModule);
    } catch {
      return null;
    }
  };
  for (const anchor of anchors) {
    for (let dir = dirname(anchor), prev = ""; dir !== prev && dir.length > 0; prev = dir, dir = dirname(dir)) {
      const direct = await tryImport(resolveEmbeddingFrom(dir));
      if (direct) return direct;
      for (const child of childDirNames(dir)) {
        const sib = await tryImport(resolveEmbeddingFrom(join(dir, child, "node_modules")));
        if (sib) return sib;
      }
    }
  }
  return null;
}

// Same contract as @anysearch-cli/embedding's embedText: null when the arm cannot
// produce a vector (package absent, transformers missing, circuit open, or
// empty input). Callers already degrade on null — this wrapper only adds the
// package-absence branch.
export async function embedText(text: string, role: "query" | "passage"): Promise<Float32Array | null> {
  const m = await loadEmbedding();
  if (!m) return null;
  return m.embedText(text, role);
}

/** Returned when the embedding package cannot be loaded (missing or broken). */
export const EMBEDDING_MODEL_UNAVAILABLE = "unavailable";

/**
 * Identity recorded in memory_embeddings.model / retrieval_chunk_vectors.model:
 * model id + pinned revision, or EMBEDDING_MODEL_UNAVAILABLE when the package
 * cannot be loaded. Carrying the revision makes a weights change read as a new
 * model, so existing vectors stop matching and backfill-vectors re-embeds them.
 */
export async function embeddingModelId(): Promise<string> {
  const m = await loadEmbedding();
  if (!m) return EMBEDDING_MODEL_UNAVAILABLE;
  if (typeof m.embeddingModelIdentity === "function") return m.embeddingModelIdentity();
  // An older installed embedding package predates embeddingModelIdentity: it
  // can only write the bare id, which never matches a new copy's id@revision.
  // Say so once; otherwise two copies keep re-embedding each other's rows.
  if (!warnedBareModelId) {
    warnedBareModelId = true;
    warnSink(
      "[anysearch] 这个 embedding 副本没有版本身份，向量只记裸模型名；" +
      "装成同一版本后，ans memory backfill-vectors 会用 id@revision 重算一遍。\n",
    );
  }
  return m.EMBEDDING_MODEL_ID;
}

export interface ArmTelemetry {
  loads: number;
  embeds: number;
  failures: number;
  circuitOpen: boolean;
  // absent distinguishes "package not installed" from
  // "installed but quiet" — both report zero counters otherwise.
  absent: boolean;
}

export async function armTelemetry(): Promise<ArmTelemetry> {
  const m = await loadEmbedding();
  if (!m) return { loads: 0, embeds: 0, failures: 0, circuitOpen: false, absent: true };
  return { ...m.embeddingTelemetry(), absent: false };
}

// Dot product over L2-normalized vectors (= cosine for normalized inputs).
// Mirrors @anysearch-cli/embedding's cosineSimilarity exactly — inlined so callers
// never import the optional package for pure math.
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

// ponytail: test-only seam — force the module absent (null) or present (module
// object), or restore real probing ("auto"). Mirrors __setExtractorForTest.
export function __setEmbeddingModuleForTest(m: EmbeddingModule | null | "auto"): void {
  forced = m === "auto" ? undefined : m;
  modPromise = undefined;
  warnedBareModelId = false; // the one-time notice is part of the module identity
}

// ponytail: test-only seam — run the cache-dir handoff against a stand-in module.
export function __withCacheDirForTest(m: EmbeddingModule): EmbeddingModule {
  return withCacheDir(m);
}

// ponytail: test-only seam — resolve the sibling-root fallback against explicit
// anchor files (synthetic global layouts) instead of argv[1]/self.
export function __importEmbeddingFallbackForTest(anchors: string[]): Promise<EmbeddingModule | null> {
  return importEmbeddingFallback(anchors);
}
