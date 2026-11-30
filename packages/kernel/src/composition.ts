// Composition entry point: createEngine factory.
// lifted from apps/cli/src/composition.ts to packages/kernel.
// Both apps/cli and apps/mcp import from @anysearch-cli/kernel.
// decision 3A: pure function, no state, domain-aware provider filtering.
// decision 1A: returns RetrieverPort, not concrete RetroaererdEngine.
// decision 4A: loads domain from domains/<name>.toml convention directory.

import { TavilyProvider, AnySearchProvider, createExaProvider, createExaFetchProvider, createTavilyFetchProvider, createAnySearchFetchProvider } from "@anysearch-cli/retriever/providers";
import { isPositiveWholeInt, redactSecrets, writeStderrDiagnostic, type FetchProvider, type SearchProvider, type SearchRequest } from "@anysearch-cli/retriever";
import { createHash } from "node:crypto";
import { DEFAULT_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS, RetroaererdEngine, type ProviderGeneration } from "./engine";
import type { RetrieverPort, DomainConfigPort, SessionStorePort, BudgetLedgerPort } from "./ports";
import {
  ansAttributionRoot,
  ansDurableDbPath,
  defaultDomainsDirs,
  SqliteObservationStore,
  SqliteSessionStore,
  readActiveCalibrationBundle,
  createDomainReloader,
  domainTomlPath,
  isRecordProblemMessage,
  LOCK_HELD_NOTICE,
  resolvePolicyFromSchema,
  resolveSearchCredentials,
  type ResolvedSearchCredentials,
} from "@anysearch-cli/store";
import * as path from "node:path";
import type { AttributionCalibration } from "./calibrate";
import { credentialFileNotice } from "./credential-file-notice";
import type { CredentialSourceLabel, CredentialSources } from "./credential-sources";
import type { HostEnv } from "./host-env";
import {
  describeDomainFallback,
  domainConstraintFailure,
  DomainConstraintError,
  resolveDomainConstraint,
  type DomainConstraintFailure,
} from "./domain-constraint";

// Map provider ids to constructors.
// ponytail: wrap in try/catch — a provider whose constructor throws is skipped, not crashed.
// Exa is the only arm that can throw, and only on a key it cannot use (a
// header-invalid value does it). A missing key gets its free-quota arm instead
// (#500); tavily builds a client without a key and anysearch goes anonymous, so their
// missing key surfaces at call time.
// T7 ruling: the skip is fail-open named degradation, never silent — a failed
// construction writes a named stderr line and lands in
// CompositionResult.providerBuildErrors. Missing-key/config faults and
// unexpected construction bugs degrade identically (the arm is absent either
// way); only the message wording differs (the former hints at the key env).
//
// #301: the credential passed in comes from the shared resolver (explicit env
// first, then the user credential file), so a GUI host with no shell env still
// authenticates. Tavily and anysearch keep their own env fallback as a last
// resort; exa's factory takes the argument as the whole answer (#500) — a
// missing one is the free-quota arm, never a second env read.
type CredentialSource = ResolvedSearchCredentials | undefined;

const PROVIDER_CONSTRUCTORS: Record<string, (creds: CredentialSource) => SearchProvider> = {
  tavily: (creds) => new TavilyProvider(creds?.tavily?.apiKey),
  exa: (creds) => createExaProvider(creds?.exa?.apiKey),
  anysearch: (creds) => new AnySearchProvider(creds?.anysearch?.apiKey, creds?.anysearch?.endpoint),
};

/** 编不过的断言：条件为 false 时类型检查直接红。 */
type AssertTrue<T extends true> = T;

/**
 * 读页臂的构造表：id 和搜索臂一样，但单独一张表。
 */
const FETCH_PROVIDER_CONSTRUCTORS = {
  exa: (creds: CredentialSource) => createExaFetchProvider(creds?.exa?.apiKey),
  tavily: (creds: CredentialSource) => createTavilyFetchProvider(creds?.tavily?.apiKey),
  anysearch: (creds: CredentialSource) => createAnySearchFetchProvider(creds?.anysearch?.apiKey, creds?.anysearch?.endpoint),
} satisfies Record<string, (creds: CredentialSource) => FetchProvider>;

// 读页顺序固定：Exa → Tavily → AnySearch。域配置只能缩小名单，不能改顺序——
// 几家的覆盖面和价钱不一样，统一排一次比每个域各排一份好管。
const FETCH_PROVIDER_ORDER = ["exa", "tavily", "anysearch"] as const satisfies
  readonly (keyof typeof FETCH_PROVIDER_CONSTRUCTORS)[];
type FetchProviderId = (typeof FETCH_PROVIDER_ORDER)[number];

// 两个方向都挡住：顺序表里写了却没实现的、实现了一家却没排位的，都编不过。
// 没排位的那家更阴：配置里明明开了，跑起来却永远不建、不报错。
type _FetchOrderCoversEveryArm = AssertTrue<
  Exclude<keyof typeof FETCH_PROVIDER_CONSTRUCTORS, FetchProviderId> extends never ? true : false
>;

/**
 * Trim every resolved key once. `searchCredentials` is a public seam, so a test
 * or an embedder can hand back a whitespace-only key; the provider constructors
 * and the credential record must agree that such an arm has no key.
 */
function trimResolvedKeys(creds: CredentialSource): CredentialSource {
  if (!creds) return creds;
  const key = (value?: string) => value?.trim() || undefined;
  return {
    ...creds,
    ...(creds.tavily ? { tavily: { ...creds.tavily, apiKey: key(creds.tavily.apiKey) } } : {}),
    ...(creds.exa ? { exa: { ...creds.exa, apiKey: key(creds.exa.apiKey) } } : {}),
    ...(creds.anysearch ? { anysearch: { ...creds.anysearch, apiKey: key(creds.anysearch.apiKey) } } : {}),
  };
}

/**
 * Which of the two things a provider-construction throw means, for callers that
 * have to word it themselves. The message is never returned or reprinted: it can
 * carry the key (see buildArm).
 */
export function classifyProviderBuildError(error: unknown): "credential" | "unexpected" {
  const raw = String(error instanceof Error ? error.message : error);
  return /api[ _-]?key|401|unauthorized|invalid header value/i.test(raw) ? "credential" : "unexpected";
}

// Builds one provider arm; a construction failure is surfaced on stderr —
// stdout stays protocol-pure for MCP — and, when a map is passed, recorded in
// providerBuildErrors by provider id. Page-read arms pass no map and only log
// to stderr. Unknown ids are skipped, including Object.prototype names.
function buildArm<T>(
  id: string,
  constructors: Record<string, (creds: CredentialSource) => T>,
  label: string,
  providerBuildErrors: Record<string, string> | undefined,
  creds: CredentialSource,
): T | undefined {
  const construct = Object.hasOwn(constructors, id) ? constructors[id] : undefined;
  if (!construct) return undefined;
  try {
    return construct(creds);
  } catch (error) {
    // Constructor error text is never recorded verbatim: constructors receive
    // the API key, and runtime error messages can embed it (e.g. Node's
    // "Headers.append: <value> is an invalid header value"). Only a safe
    // category rides stderr and providerBuildErrors (CWE-532). An invalid
    // header value at construction time is a malformed auth header — worded as
    // a credential fault regardless of which provider threw.
    const message = classifyProviderBuildError(error) === "credential"
      ? "permanent: missing/invalid credential — set the provider's API key env"
      : "unexpected construction fault";
    if (providerBuildErrors) providerBuildErrors[id] = message;
    writeStderrDiagnostic("[anysearch] " + label + " " + id + " construction failed: " + message + "\n");
    return undefined;
  }
}

function buildProviders(
  ids: string[],
  providerBuildErrors: Record<string, string>,
  creds: CredentialSource,
): SearchProvider[] {
  return ids
    .map((id) => buildArm(id, PROVIDER_CONSTRUCTORS, "provider", providerBuildErrors, creds))
    .filter((p): p is SearchProvider => p !== undefined);
}

// Page-read build failures are only a stderr line. They never enter the
// search-facing providerBuildErrors: a page-read arm does not join the search
// fanout. `buildArm` accepts no map here, so there is no dead error key.
function buildFetchProviders(ids: string[], creds: CredentialSource): FetchProvider[] {
  const enabled = new Set(ids);
  for (const id of ids) {
    // 域里写了读页这边没有的 id（打错，或者这家只有搜索）：说一句，别让配置看着开了
    // 却读不了页。搜索侧能不能建是另一回事，那个侧有自己的表。
    if (!Object.hasOwn(FETCH_PROVIDER_CONSTRUCTORS, id)) {
      writeStderrDiagnostic(
        "[anysearch] 读页没有信息源 id \"" + id + "\"：检查是不是打错了，或者这家只有搜索\n",
      );
    }
  }
  return FETCH_PROVIDER_ORDER
    .filter((id) => enabled.has(id))
    .map((id) => buildArm(id, FETCH_PROVIDER_CONSTRUCTORS, "fetch provider", undefined, creds))
    .filter((p): p is FetchProvider => p !== undefined);
}

/**
 * Turn a credential-resolution failure into a sentence safe to show. Only a
 * recognised category and a bare errno are quoted: this text comes from a module
 * that reads a key file, so an unrecognised message is exactly the case where a
 * key fragment could ride along. Each branch names the fix, so a permissions
 * fault never reads as "delete the file".
 */
function classifyCredentialFault(error: unknown): string {
  const raw = String(error instanceof Error ? error.message : error);
  const code = /\b(EACCES|EPERM|ENOENT|EISDIR|EROFS|ENOSPC|EMFILE|ENFILE|EBUSY|ETIMEDOUT|ENOTDIR|ENAMETOOLONG)\b/.exec(raw)?.[1];
  // A permission fault outranks the wording: the same "could not read it" text
  // is used for EACCES and for a syntax error, and advising "delete the file" on
  // a permissions problem would destroy the user's other keys for nothing.
  const permission = code === "EACCES" || code === "EPERM" || code === "EROFS";

  // A record inside a readable file is the one fault `ans auth repair` fixes, so
  // it gets the published notice's own sentence instead of the flat one below.
  if (!permission && isRecordProblemMessage(raw)) {
    return credentialFileNotice({ kind: "invalid-record" }).notice;
  }

  // File-level faults only: every record detail is matched above, so repeating
  // those phrases here would leave two patterns competing for one message.
  if (/not valid JSON|missing the "bindings" list/i.test(raw)) {
    return permission
      ? "the user credential file could not be read (" + code + "); check its permissions"
      : "the user credential file is not readable as stored keys; fix or remove it, then retry";
  }
  if (/refusing to write/i.test(raw)) {
    // The refusal carries the real cause (permissions, an unusable ACL tool, a
    // failed protection check, a held lock). Keeping the category is what lets a
    // user tell "fix the folder" from "a write lock is held".
    if (raw.includes(LOCK_HELD_NOTICE)) {
      return "the credential file is locked; " + LOCK_HELD_NOTICE;
    }
    // An ACL/protection fault is checked before the errno rules: it is thrown
    // after the write itself succeeded, so an errno in the message says nothing
    // about why the protection failed. Anchored on the wording store really
    // throws - a bare /ACL/ would also match the file path every message carries.
    if (/\bDACL\b|POSIX mode|not a regular file|owned by another account/i.test(raw)) {
      return "the credential file could not be locked to your account (" + (code ?? "protection fault") + "); check the folder's permissions";
    }
    // Everything else is classified by errno, not by wording. `writeProtectedFile`
    // re-throws the raw reason, so a message may carry an errno with no
    // "cannot create" prefix at all; keying on the phrase would make these
    // branches dead for the cases they exist for.
    if (permission) {
      return "the credential file's folder refused access (" + code + "); check its permissions";
    }
    if (code === "ENOSPC") return "there is no space left for the credential file; free some space and retry";
    if (code === "ENOTDIR" || code === "ENAMETOOLONG") {
      return "the credential file's folder path is not usable (" + code + "); check the config root";
    }
    if (code === "EMFILE" || code === "ENFILE") {
      return "this process has too many files open to write the credential file (" + code + "); close some and retry";
    }
    if (code === "EBUSY") {
      return "the credential file is in use (" + code + "); retry in a moment";
    }
    return "the credential file could not be written; check the folder's permissions";
  }
  if (code === "ETIMEDOUT") {
    // Not "the file is unreadable": a timeout means the storage behind it did not
    // answer (a network mount, a busy disk), and the fix is to look there.
    return "the user credential file did not respond in time (ETIMEDOUT); check the disk or network mount behind it";
  }
  if (code) return "the user credential file could not be read (" + code + ")";
  return "the user credential file could not be read; run `ans auth list` to check it";
}

export interface CompositionResult {
  retriever: RetrieverPort;
  /** The frozen environment this assembly was built in. */
  host: HostEnv;
  config?: DomainConfigPort;
  store: SessionStorePort;
  /**
   * Page-read arms this engine built, in preference order. Always present on a
   * `createEngine` result (possibly empty). Optional on the interface so
   * hand-built CompositionResults in tests stay source-compatible; a host that
   * omits it simply does not expose the fetch tool.
   */
  fetchProviders?: FetchProvider[];
  observation: SqliteObservationStore;
  // exposed so cross-round merged attribution can reuse the same
  // immutable active head instead of silently falling back to the legacy floor.
  calibration?: AttributionCalibration;
  // Construction-time absence per search provider id; empty when every enabled
  // arm built. Page-read failures go to stderr only. This is the startup
  // generation; a per-search record rides envelope metadata.
  providerBuildErrors: Record<string, string>;
  // T2 #177: the per-call budget ledger bound to `store`'s connection. Exposed so
  // the PiAgentRuntime wiring (#178) passes this same instance — one budget row
  // per session, never a second ledger over the same DB. Optional so hand-built
  // CompositionResult mocks (tests, embedders) stay source-compatible; every
  // createEngine result supplies it.
  // #188: the domain name this engine was created for, so runtime reloaders
  // resolve the same TOML instead of falling back to ANS_DOMAIN/default.
  domainName?: string;
  // #306: whether that name was declared by the operator. Travels with
  // `domainName` so a long-lived host cannot re-read the env later and pair one
  // call's `declared` with an engine built for another name.
  domainDeclared?: boolean;
  // #188: the same domain dirs the loader used, passed on to runtime reloaders
  // so a base TOML in a host-specific dir stays resolvable on a live re-read.
  domainsDirs?: string[];
  ledger?: BudgetLedgerPort;
  // Key record of the generation this engine started on (env vs user credential
  // file), so a degraded arm can say "no key" instead of only "construction
  // failed". Never carries a secret value. A refresh does not rewrite this
  // field; per-search results carry their own generation in envelope metadata.
  // Undefined when no seam was passed.
  credentialSources?: CredentialSources;
  // This engine's per-request deadline in ms — 4000 by default, 8000 for MCP
  // and `ans chat` (#654), or raised by `--deadline` / eval. Optional so
  // hand-built mocks stay source-compatible; every createEngine result supplies it.
  requestTimeoutMs?: number;
}

// createEngine: build configured engine.
// If domain is provided, loads TOML + filters providers by sources.enabled.
// If domain is omitted, all providers are registered (full fanout, skipping those without API keys).
// persistent DB path for maintenance commands (consolidate / forget / backfill).
// ANS_DB_PATH overrides; default ~/.ans/anysearch.db (#323).
// Kernel does not read env elsewhere, but path resolution is composition-root I/O (pits: keep it here).
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return ansDurableDbPath(env);
}

// attribution calibration lives on disk as a revision-root head
// pointer; only the wiring resolves it. Nothing in this repo derives a bundle
// any more, so a shipped install stays on the legacy floor until one is
// installed by hand; default joins the ~/.ans dir convention.
export function resolveAttributionRevisionRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ANS_ATTRIBUTION_GOLD_REVISION_ROOT && env.ANS_ATTRIBUTION_GOLD_REVISION_ROOT.trim();
  if (explicit) return path.resolve(explicit);
  return ansAttributionRoot(env);
}

// Fail-open: missing/corrupt head or bundle yields undefined and the engine
// stays on the legacy 0.6 floor (degraded path).
export function resolveActiveAttributionCalibration(
  env: NodeJS.ProcessEnv = process.env,
): AttributionCalibration | undefined {
  try {
    const active = readActiveCalibrationBundle(resolveAttributionRevisionRoot(env));
    if (!active) return undefined;
    return Object.freeze({
      params: Object.freeze({ ...active.bundle.params }),
      thresholds: Object.freeze({ ...active.bundle.thresholds }),
    });
  } catch (error) {
    // Fail-open stays, but a thrown fault (I/O, parse) is unexpected - surface
    // it instead of silently decaying to the legacy floor with no trace.
    // stderr only: MCP servers must keep stdout protocol-pure.
    process.stderr.write("[anysearch] attribution calibration load failed: " + String(error && (error as Error).message || error) + "\n");
    return undefined;
  }
}

// A typo (150000) must not hold a measurement open for minutes; 15s is
// already a wide window for one search.
const EVAL_REQUEST_TIMEOUT_CAP_MS = 15000;

// The kernel never reads `ANS_EVAL_REQUEST_TIMEOUT_MS`, so the number can only
// arrive as an argument. `capMs` defaults to the eval ceiling; `--deadline`
// raises it to the flag's own ceiling so a user choice is not silently cut.
// The result is always something the engine accepts: whole milliseconds in
// [1, MAX_REQUEST_TIMEOUT_MS]. Fractions fall back to the default instead of
// being truncated into a 1ms budget nobody asked for, and a cap above the
// engine's ceiling is clamped rather than thrown from the constructor.
function resolveRequestTimeoutMs(raw?: number, capMs = EVAL_REQUEST_TIMEOUT_CAP_MS): number {
  if (!isPositiveWholeInt(raw)) return DEFAULT_REQUEST_TIMEOUT_MS;
  // A cap at or above 1ms is rounded down. Anything smaller is invalid and
  // falls back to the eval ceiling; it must not become a 1ms budget that
  // cancels every arm.
  const cap = Number.isFinite(capMs) && capMs >= 1
    ? Math.min(Math.floor(capMs), MAX_REQUEST_TIMEOUT_MS)
    : EVAL_REQUEST_TIMEOUT_CAP_MS;
  return Math.min(raw, cap, MAX_REQUEST_TIMEOUT_MS);
}

/**
 * The budget to report for one fanout: the wrapper's own value, else the
 * result's copy, both only when they are a positive whole number; else the
 * engine default. Clamped to MAX_REQUEST_TIMEOUT_MS, setTimeout's ceiling; the
 * 15s EVAL_REQUEST_TIMEOUT_CAP_MS is not applied here, so a wrapper that reports
 * two hours is reported as two hours.
 */
export function reportedDeadlineMs(eng: Pick<CompositionResult, "requestTimeoutMs" | "retriever">): number {
  const retrieverMs = eng.retriever.requestTimeoutMs;
  if (isPositiveWholeInt(retrieverMs)) return Math.min(retrieverMs, MAX_REQUEST_TIMEOUT_MS);
  if (isPositiveWholeInt(eng.requestTimeoutMs)) return Math.min(eng.requestTimeoutMs, MAX_REQUEST_TIMEOUT_MS);
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * One credential-resolution pass, before any provider is built. `fingerprint`
 * condenses what the providers consume (each arm's key hash, where it came from,
 * the anysearch endpoint, and the file fault) so a re-read that finds the same
 * answer rebuilds nothing. No value here is ever logged.
 */
interface CredentialResolution {
  creds: CredentialSource;
  credentialSources: CredentialSources | undefined;
  fingerprint: string;
  warnings: string[];
  failure?: { reason: string; fromEnvironment: boolean };
}

interface BuiltGeneration extends ProviderGeneration {
  fetchProviders: FetchProvider[];
  fingerprint: string;
}

/** The keyless case: no seam was configured, so there is nothing to re-read. */
function noCredentialSeam(): CredentialResolution {
  return { creds: undefined, credentialSources: undefined, fingerprint: "no-seam", warnings: [] };
}

function hashKey(value: string | undefined): string {
  const key = value?.trim();
  // A key value never appears in the fingerprint itself; only its digest does.
  return key ? createHash("sha256").update(key).digest("hex") : "-";
}

interface CredentialArm {
  label: CredentialSourceLabel;
  keyHash: string;
  endpoint: string;
}

/**
 * The one rule for what a resolved arm contributes: a trimmed key means the
 * source label wins; no key means `none`, a `-` fingerprint slot, and (for
 * anysearch) the endpoint still travels.
 */
function credentialArm(id: "tavily" | "exa" | "anysearch", creds: CredentialSource): CredentialArm {
  const entry = { tavily: creds?.tavily, exa: creds?.exa, anysearch: creds?.anysearch }[id];
  const hasKey = Boolean(entry?.apiKey);
  return {
    label: hasKey && entry ? entry.source : "none",
    keyHash: hashKey(entry?.apiKey),
    endpoint: id === "anysearch" ? (creds?.anysearch?.endpoint?.trim() || "-") : "-",
  };
}

function credentialArms(creds: CredentialSource): Record<"tavily" | "exa" | "anysearch", CredentialArm> {
  return {
    tavily: credentialArm("tavily", creds),
    exa: credentialArm("exa", creds),
    anysearch: credentialArm("anysearch", creds),
  };
}

function credentialFingerprint(
  status: "resolved" | "failed",
  creds: CredentialSource,
  failure?: string,
): string {
  const arms = credentialArms(creds);
  return createHash("sha256").update(JSON.stringify({
    status,
    ...(failure ? { failure } : {}),
    tavily: [arms.tavily.keyHash, arms.tavily.label === "none" ? "-" : arms.tavily.label, arms.tavily.endpoint],
    exa: [arms.exa.keyHash, arms.exa.label === "none" ? "-" : arms.exa.label, arms.exa.endpoint],
    anysearch: [arms.anysearch.keyHash, arms.anysearch.label === "none" ? "-" : arms.anysearch.label, arms.anysearch.endpoint],
    fault: creds?.credentialFileFault
      ? { kind: creds.credentialFileFault.kind, errno: creds.credentialFileFault.errno ?? null }
      : null,
  })).digest("hex");
}

function describeResolvedCredentials(
  creds: CredentialSource,
): Extract<CredentialSources, { status: "resolved" }> {
  const arms = credentialArms(creds);
  return {
    status: "resolved",
    tavily: arms.tavily.label,
    exa: arms.exa.label,
    anysearch: arms.anysearch.label,
    // Design: omit the field rather than write null — a seam that never read
    // a file must not claim the file is healthy.
    ...(creds?.credentialFileFault
      ? { credentialFileFault: credentialFileNotice(creds.credentialFileFault) }
      : {}),
  };
}

/**
 * Resolve once, retrying a thrown read once when asked. A second throw keeps the
 * documented fallback: environment-only keys, `status: "failed"`, and no old
 * file key is carried into the new generation. The second env read is guarded
 * too: fail-open means "no keys", never a search that throws while refreshing.
 */
function resolveCredentials(
  seam: (env?: NodeJS.ProcessEnv) => ResolvedSearchCredentials,
  env: NodeJS.ProcessEnv,
  attempts: number,
): CredentialResolution {
  let thrown: unknown;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    try {
      const creds = trimResolvedKeys(seam(env));
      return {
        creds,
        credentialSources: describeResolvedCredentials(creds),
        fingerprint: credentialFingerprint("resolved", creds),
        warnings: creds?.warnings ?? [],
      };
    } catch (error) {
      thrown = error;
    }
  }

  let fromEnvironment = false;
  let creds: CredentialSource;
  try {
    creds = trimResolvedKeys(resolveSearchCredentials(env, { credentialsFile: { bindings: [] } }));
    fromEnvironment = true;
  } catch {
    creds = undefined;
  }
  // Classified, never forwarded: this text reaches stderr and the engine
  // result, and the resolver reads a key file (CWE-532, same rule as buildArm).
  const reason = classifyCredentialFault(thrown);
  return {
    creds,
    credentialSources: { status: "failed", error: reason },
    fingerprint: credentialFingerprint("failed", creds, reason),
    warnings: [],
    failure: { reason, fromEnvironment },
  };
}

/** Say it once, when the generation it describes is the one being installed. */
function reportCredentialResolution(resolution: CredentialResolution): void {
  if (resolution.failure) {
    const { reason, fromEnvironment } = resolution.failure;
    writeStderrDiagnostic(
      "[anysearch] search credentials could not be resolved: " + reason +
      (fromEnvironment
        ? " — falling back to environment variables only\n"
        : " — the second read failed too; exa falls back to its free-quota arm, tavily / anysearch to their own env reads\n"),
    );
    return;
  }
  for (const warning of resolution.warnings) {
    // Same rule as a thrown fault: the sentence is useful, so it is kept,
    // but only after anything key-shaped has been removed.
    writeStderrDiagnostic("[anysearch] " + redactSecrets(warning) + "\n");
  }
}

function buildGeneration(
  providerIds: readonly string[],
  fetchProviderIds: readonly string[],
  resolution: Pick<CredentialResolution, "creds" | "credentialSources" | "fingerprint">,
): BuiltGeneration {
  const providerBuildErrors: Record<string, string> = {};
  const providers = buildProviders([...providerIds], providerBuildErrors, resolution.creds);
  const fetchProviders = buildFetchProviders([...fetchProviderIds], resolution.creds);
  return {
    providers,
    fetchProviders,
    credentialSources: resolution.credentialSources,
    providerBuildErrors,
    fingerprint: resolution.fingerprint,
  };
}

export interface CreateEngineOptions {
  /**
   * The environment this assembly sees, captured once at the host
   * boundary. Its `env` is the frozen snapshot credential resolution uses on
   * every search; a later process.env change cannot reach a running engine.
   */
  host: HostEnv;
  dbPath?: string;
  attributionCalibration?: AttributionCalibration;
  domainsDirs?: string[];
  /**
   * #301: where the search arms' keys come from. Pass the shared resolution
   * (env first, then the user credential file) so a host without a shell env
   * still authenticates; omit it and tavily/anysearch keep their own env
   * fallback (the pre-#301 behaviour) while exa takes the free-quota arm
   * (#500) — an embedder that wants a configured key must pass the seam.
   */
  searchCredentials?: (env?: NodeJS.ProcessEnv) => ResolvedSearchCredentials;
  /**
   * #649/#654: how long one search waits before it stops fanning out, in
   * milliseconds. Omitted keeps the engine's default (4s); this is the one
   * seam every caller uses, so a command with its own budget never reaches
   * into the engine directly. MCP and `ans chat` pass
   * `PROGRAM_REQUEST_TIMEOUT_MS` (8s); `ans search` passes `--deadline` or
   * `ANS_EVAL_REQUEST_TIMEOUT_MS`.
   */
  requestTimeoutMs?: number;
  /**
   * Upper bound applied to `requestTimeoutMs`. Defaults to the eval ceiling
   * (15s); `--deadline` raises it to the flag's 60s ceiling so a user choice
   * is not silently shortened.
   */
  requestTimeoutCapMs?: number;
  /**
   * #306: false says `domain` is the caller's convention default rather than
   * something the operator named. A missing default then keeps the old
   * no-filtering fallback; a declared name that is missing stops the build.
   * Omitted means declared — passing a name is a request for that domain.
   */
  domainDeclared?: boolean;
}

export function createEngine(domain: string | undefined, opts: CreateEngineOptions): CompositionResult {
  // #188 (CodeRabbit): keep the exact dirs the loader used (including the
  // default env/cwd chain), so a later reload still finds inherited bases even
  // if ANS_DOMAINS_DIR changes after construction.
  const host = opts.host;
  const domainsDirs = opts.domainsDirs ?? defaultDomainsDirs(host.env, host.cwd);
  const env = host.env;
  // The two constructor tables are the only things a generation rebuild needs;
  // keep the ids fixed for the process (domain / sources.enabled stay snapshots,
  // #112) so a credential change swaps arms, never the configured set.
  let providerIds: string[] = Object.keys(PROVIDER_CONSTRUCTORS);
  let fetchProviderIds: string[] = Object.keys(FETCH_PROVIDER_CONSTRUCTORS);

  // Resolve every search key once for this build. A warning about the
  // credential file goes straight to stderr (MCP keeps stdout protocol-pure)
  // and never carries a key value. The resolution is fail-open like every other
  // arm of this build: a throwing resolver (an unreadable file, a permission
  // fault) degrades to "the environment decides", never kills the MCP process.
  const searchCredentials = opts.searchCredentials;
  const initialResolution = searchCredentials
    ? resolveCredentials(searchCredentials, env, 1)
    : noCredentialSeam();
  reportCredentialResolution(initialResolution);
  let config: DomainConfigPort | undefined;
  let sourceWeights: Record<string, number> | undefined;
  // request-time domain URL policy resolver — wired only when
  // the domain schema loads. The lazy-mtime reloader refreshes the schema when
  // the TOML changes; resolvePolicyFromSchema runs on every search() call so
  // TOML edits take effect without restart, and ANS_URL_ALLOWLIST appends hosts
  // only when ANS_ALLOW_ENV_OVERRIDE is 1/true — 0/false/empty drops the list here
  // with no warning (the warning prints in pi-runtime and the plugin server), and
  // any other value makes the policy resolver throw. The list itself is parsed
  // either way, so a malformed ANS_URL_ALLOWLIST throws even with the switch off.
  // Deny comes from the TOML only. No cached policy snapshot lives inside the retriever.
  let urlPolicy: (() => { allow: readonly string[]; deny: readonly string[]; policyVersion: string }) | undefined;
  // repo-level vertical default — lazy resolver over the
  // same liveSchema the urlPolicy reloader maintains (TOML edits take effect
  // without restart); absent vertical returns undefined.
  let repoVertical: (() => SearchRequest["vertical"]) | undefined;

  // Passing a name is itself a request for that domain unless the caller says
  // the name is its convention default (see `domainDeclared`); read once so the
  // build and the request-time re-read cannot disagree. No name at all means
  // nobody declared one, whatever the caller passed.
  const domainDeclared = Boolean(domain) && opts.domainDeclared !== false;
  if (domain) {
    // #306: one three-state answer instead of a try/catch that turns every
    // absence into a full fanout. `declared: false` is the caller saying "this
    // name is my convention default, not something the operator asked for" — a
    // missing default keeps the old fallback, a broken one never does.
    const constraint = resolveDomainConstraint({
      name: domain,
      declared: domainDeclared,
      dirs: domainsDirs,
    });
    if (constraint.state === "failed") {
      if (constraint.fatal) throw new DomainConstraintError(constraint);
      process.stderr.write("[anysearch] " + describeDomainFallback(constraint) + "\n");
    }
    if (constraint.state === "established") {
      const schema = constraint.schema;
      config = schema as DomainConfigPort;
      const enabled = schema.sources.enabled;
      sourceWeights = schema.sources.weights;
      providerIds = enabled;
      fetchProviderIds = enabled;
      // resolve the TOML path through the same chain the loader used
      // (env -> CWD -> caller-supplied dirs), then hand the engine a reloader that
      // reports a failed re-read instead of hiding it behind "unchanged".
      const tomlPath = domainTomlPath(host.cwd, domain, domainsDirs, host.env);
      const reload = createDomainReloader(tomlPath, domainsDirs, { env: host.env, cwd: host.cwd });
      let liveSchema = schema;
      // #306: a failed re-read becomes the same three-state failure the build
      // used, with the reloader's own `fault` kept intact — a declared name that
      // vanished is a fault, while the convention default vanishing is the legal
      // fallback. `domainConstraintFailure` decides `fatal`, so this path cannot
      // grow a second rule that disagrees with `legalAbsence` in the runtime.
      let liveFault: DomainConstraintFailure | undefined;
      let warnedFallback = false;
      const live = () => {
        const probe = reload();
        if (probe.kind === "reloaded") {
          liveSchema = probe.schema;
          liveFault = undefined;
        } else if (probe.kind === "failed") {
          liveFault = domainConstraintFailure({
            name: domain,
            declared: domainDeclared,
            fault: probe.fault,
            reason: probe.reason,
          });
        }
        if (liveFault?.fatal) throw new DomainConstraintError(liveFault);
        if (liveFault && !warnedFallback) {
          warnedFallback = true;
          process.stderr.write(
            "[anysearch] 没指定领域，默认的领域 TOML 读不到了（" + liveFault.reason +
              "），这次沿用上次读到的配置继续。\n",
          );
        }
        return liveSchema;
      };
      urlPolicy = () => resolvePolicyFromSchema(live(), host.env);
      // Internal field is sub_domain in TOML (wire-adjacent declaration);
      // mapped to subDomain at this boundary so the kernel stays vertical*.
      repoVertical = () => {
        const v = live().sources.vertical;
        return v ? { domain: v.domain, ...(v.sub_domain ? { subDomain: v.sub_domain } : {}) } : undefined;
      };
    }
  }

  // explicit override wins; otherwise resolve the active head on disk.
  const attributionCalibration = opts.attributionCalibration ?? resolveActiveAttributionCalibration(host.env);
  // ponytail: share one SessionStore across CLI + MCP. In-memory DB by default;
  // opts.dbPath enables durable store for maintenance commands.
  const dbPath = opts.dbPath ?? ":memory:";
  const store = new SqliteSessionStore(dbPath);
  // T2 #177: the per-call ledger shares the store's connection. Budget rows are
  // created/cleared by #187's session-registration point (initBudget /
  // clearBudgetCaps on the Active Domain's [budget]); this root never creates
  // one, so a session without [budget] keeps #187's "no row = unmetered pass".
  // The engine acts on the ledger only when a search carries a session id
  // (Query.sessionId, threaded by PiAgentRuntime); stateless `search` calls keep
  // both gates closed.
  const ledger: BudgetLedgerPort | undefined = (() => {
    try {
      return store.createBudgetLedger();
    } catch (e) {
      // T2 #177: a legacy DB whose #187 `configured` migration failed must not
      // take the whole startup path down (ans search / MCP boot). Degrade to
      // "budget disabled" with a named stderr line; the anchors path still works.
      process.stderr.write("[anysearch] budget ledger unavailable: " + String(e instanceof Error ? e.message : e) + "\n");
      return undefined;
    }
  })();
  // The generation this engine starts on; the same builder runs on every
  // credential refresh.
  let currentGeneration = buildGeneration(providerIds, fetchProviderIds, initialResolution);
  // One array for the lifetime of the engine: ans_chat sessions hold this
  // reference, so a refresh replaces its contents instead of the array itself.
  const fetchProviders: FetchProvider[] = [...currentGeneration.fetchProviders];

  // Re-read once before every fanout. Rebuilding is single-flight: concurrent
  // searches that both notice a change wait on the same promise, so provider
  // constructors and the one stderr report run once.
  let refreshing: Promise<BuiltGeneration> | undefined;
  let engine: RetroaererdEngine | undefined;
  const ensureFreshCredentials = (): Promise<BuiltGeneration> | undefined => {
    // No seam means there is nothing to reread; the engine keeps whatever
    // generation it currently holds (including explicitly registered arms).
    if (!searchCredentials) return undefined;
    if (refreshing) return refreshing;
    refreshing = Promise.resolve()
      .then(() => {
        const nextResolution = resolveCredentials(searchCredentials, env, 2);
        if (nextResolution.fingerprint === currentGeneration.fingerprint) {
          // Content unchanged: nothing to rebuild, nothing to report again.
          return currentGeneration;
        }
        reportCredentialResolution(nextResolution);
        const next = buildGeneration(providerIds, fetchProviderIds, nextResolution);
        // Old providers are only dropped here. A failed refresh never falls back
        // to the previous generation: a retired secret may be the leaked value
        // this whole path exists to stop sending.
        engine?.replaceProviders(next);
        fetchProviders.splice(0, fetchProviders.length, ...next.fetchProviders);
        currentGeneration = next;
        return next;
      })
      .catch(() => {
        // An unexpected fault in the refresh chain must not fail the user's
        // search. Never install the previous generation here: it can still hold
        // a retired key. Rebuild from environment-only keys instead.
        try {
          const fallback = resolveCredentials(
            (fallbackEnv) => resolveSearchCredentials(fallbackEnv ?? env, { credentialsFile: { bindings: [] } }),
            env,
            1,
          );
          const next = buildGeneration(providerIds, fetchProviderIds, fallback);
          engine?.replaceProviders(next);
          fetchProviders.splice(0, fetchProviders.length, ...next.fetchProviders);
          currentGeneration = next;
          writeStderrDiagnostic("[anysearch] credential refresh failed unexpectedly; using environment keys only\n");
          return next;
        } catch {
          // Even the environment-only rebuild failed. Keeping the last
          // generation is the only way to answer; the next search retries.
          writeStderrDiagnostic("[anysearch] credential refresh failed; the previous generation is still in use\n");
          return currentGeneration;
        }
      })
      .finally(() => { refreshing = undefined; });
    return refreshing;
  };

  // One number, resolved once — the engine runs on it and the eval report
  // stamps it, so a measurement can never lose the clock it was taken under.
  const requestTimeoutMs = resolveRequestTimeoutMs(opts.requestTimeoutMs, opts.requestTimeoutCapMs);
  const engineOpts: ConstructorParameters<typeof RetroaererdEngine>[1] = {
    requestTimeoutMs,
    ...(sourceWeights ? { sourceWeights } : {}),
    ...(attributionCalibration ? { attributionCalibration } : {}),
    // domain-name rides with the resolver for audit attributes.
    ...(urlPolicy ? { urlPolicy, domainName: domain } : {}),
    ...(repoVertical ? { repoVertical } : {}),
    // per-call budget reserve→settle (T2 #177) — port present when the store
    // could build its ledger; session id is per search, so the gate opens only
    // on the chat/ans_chat paths.
    ...(ledger ? { ledger } : {}),
    // Design: the store owns anchor disk I/O; the engine only sees the port —
    // kernel purity (T7 decision #93). Writes fire only when the engine also
    // has a sessionId (per-search Query.sessionId, or construction-time opts).
    anchors: {
      saveAnchor: (sessionId, anchorType, payload) => store.saveAnchor(sessionId, anchorType, payload),
    },
  };
  engine = new RetroaererdEngine(currentGeneration.providers, {
    ...engineOpts,
    beforeSearch: ensureFreshCredentials,
  });
  // Install the full generation (search arms, fetch arms, and the credential
  // record) through the one swap path; the positional array above only seeds
  // the constructor.
  engine.replaceProviders(currentGeneration);
  const retriever: RetrieverPort = engine;
  const observation = new SqliteObservationStore(dbPath);
  const result: CompositionResult = {
    retriever,
    host,
    config,
    store,
    fetchProviders,
    observation,
    calibration: attributionCalibration,
    providerBuildErrors: currentGeneration.providerBuildErrors,
    domainName: domain,
    domainDeclared,
    domainsDirs,
    ledger,
    credentialSources: currentGeneration.credentialSources,
    requestTimeoutMs,
  };
  return result;
}
