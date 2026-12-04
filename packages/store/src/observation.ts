// -D5: local-first observation asset.
// The internal representation is the schema contract. Exporters translate it
// to volatile gen_ai.* semantics only at the boundary.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { openDatabase, tableHasColumns } from "./db";
import { beginInit, endInit, execDdlAtomically, withInitBusyRetry } from "./sqlite-init.js";
// #310: the same pre-migration snapshot the session store takes, so a caller
// that opens this store on its own (createEngine opens it second) still cannot
// migrate a physical database without a recovery point. On the shared
// createEngine path this call probes, finds the layout current (the session
// store's assembly already finished), and returns instantly — two calls are
// two cheap SELECTs, never two snapshots.
import { ensurePreMigrationBackup } from "./migration-backup.js";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type {
  SpanAttributes,
  SpanLink,
  SpanOptions,
  SpanStatus,
  TelemetryContext,
  TelemetrySpan,
  TelemetryPropagation,
  TelemetryCarrier,
} from "@earendil-works/pi-telemetry";

export const OBSERVATION_SCHEMA_URL = "anysearch://schemas/observation/1.0.0";
export const OBSERVATION_SCHEMA_VERSION = 2;
// PRAGMA user_version is the version of the observation SQLite store, which is
// a separate counter from OBSERVATION_SCHEMA_VERSION (the exported trace
// payload's shape). The store gained observability_spans.links_json in v3 so
// the adapter can satisfy pi-telemetry 1.5.1's span-link contract; the payload
// shape did not change, which is why the two numbers differ. Fresh-create and
// incremental-migration paths MUST still converge on the same column + index
// set for a given user_version.
export const OBSERVATION_USER_VERSION = 3;
export const SEMCONV_GENAI_COMMIT = "b5d8440f6f126738fd50f927752cd669772c517b";
export const SEMCONV_LEGACY_TAG = "v1.42.0";
export const SEMCONV_LEGACY_COMMIT = "ae3a98640194ed405c4c797281502e4d3bd258b3";
export const SEMCONV_MCP_TAG = "v1.39.0";
export const SEMCONV_MCP_COMMIT = "6d05e92070f0a5c9a5bbcd396d2ebe2103377f8c";

export interface TestedWithRow {
  component: string;
  version: string;
  observedAt: string;
}

export const OBSERVATION_TESTED_WITH: readonly TestedWithRow[] = [
  { component: "open-telemetry/semantic-conventions-genai", version: SEMCONV_GENAI_COMMIT, observedAt: "2026-09-09" },
  { component: "OpenTelemetry SDK", version: "not linked (internal adapter)", observedAt: "2026-09-09" },
  { component: "exporter", version: "anysearch/otlp-json@1", observedAt: "2026-09-09" },
  { component: "local backend", version: "better-sqlite3@13.0.3", observedAt: "2026-09-09" },
];

export type ObservationAttributeValue =
  | string
  | number
  | boolean
  | string[]
  | number[]
  | boolean[];

export type ObservationAttributes = Record<string, ObservationAttributeValue | undefined>;

export type ObservationKind =
  | "cli"
  | "mcp"
  | "retrieve"
  | "generate"
  | "evaluate"
  | "invoke_agent"
  | "chat"
  | "execute_tool"
  | "plan"
  | "config";

export interface ObservationEvent {
  name: string;
  attributes: ObservationAttributes;
}

// A link crosses trace boundaries. TelemetryContext is opaque, so the only
// portable identity is its propagation carrier (traceparent, ...); attributes
// stay alongside it.
export interface ObservationLink {
  carrier?: Record<string, string>;
  attributes: ObservationAttributes;
}

export interface ObservationSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  kind: ObservationKind;
  operation: string;
  startUnixNano: number;
  endUnixNano: number;
  status: "ok" | "error";
  attributes: ObservationAttributes;
  events: ObservationEvent[];
  links?: ObservationLink[];
  error?: { name: string; message: string };
}

export interface EvaluationObservationInput {
  traceId: string;
  spanId: string;
  evaluationId: string;
  name: string;
  scoreValue?: number;
  scoreLabel?: string;
  explanation?: string;
  responseId?: string;
  evaluatedAt: string;
}

export interface ScoreObservationInput {
  rubricItem: string;
  value: number;
  label?: string;
}

export interface ObservationTrace {
  schema: typeof OBSERVATION_SCHEMA_URL;
  version: typeof OBSERVATION_SCHEMA_VERSION;
  semconvPin: typeof SEMCONV_GENAI_COMMIT;
  traceId: string;
  runId: string;
  kind: ObservationKind;
  operation: string;
  startUnixNano: number;
  endUnixNano: number;
  status: "ok" | "error";
  spans: ObservationSpan[];
  evaluations: EvaluationObservationInput[];
  scores: ScoreObservationInput[];
  attributes: ObservationAttributes;
}

const AttributeValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
  Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
]);

const AttributesSchema = Type.Record(Type.String(), AttributeValueSchema);

const ObservationEventSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    attributes: AttributesSchema,
  },
  { additionalProperties: false },
);

const ObservationLinkSchema = Type.Object(
  {
    carrier: Type.Optional(Type.Record(Type.String(), Type.String())),
    attributes: AttributesSchema,
  },
  { additionalProperties: false },
);

export const ObservationSpanSchema = Type.Object(
  {
    traceId: Type.String({ minLength: 32, maxLength: 32 }),
    spanId: Type.String({ minLength: 16, maxLength: 16 }),
    parentSpanId: Type.Union([Type.String({ minLength: 16, maxLength: 16 }), Type.Null()]),
    kind: Type.String({ minLength: 1 }),
    operation: Type.String({ minLength: 1 }),
    startUnixNano: Type.Integer({ minimum: 0 }),
    endUnixNano: Type.Integer({ minimum: 0 }),
    status: Type.Union([Type.Literal("ok"), Type.Literal("error")]),
    attributes: AttributesSchema,
    events: Type.Array(ObservationEventSchema),
    links: Type.Optional(Type.Array(ObservationLinkSchema)),
    error: Type.Optional(
      Type.Object(
        { name: Type.String(), message: Type.String() },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const EvaluationObservationSchema = Type.Object(
  {
    traceId: Type.String({ minLength: 32, maxLength: 32 }),
    spanId: Type.String({ minLength: 16, maxLength: 16 }),
    evaluationId: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    scoreValue: Type.Optional(Type.Number()),
    scoreLabel: Type.Optional(Type.String()),
    explanation: Type.Optional(Type.String()),
    responseId: Type.Optional(Type.String()),
    evaluatedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const ScoreObservationSchema = Type.Object(
  {
    rubricItem: Type.String({ minLength: 1 }),
    value: Type.Number(),
    label: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ObservationTraceSchema = Type.Object(
  {
    schema: Type.Literal(OBSERVATION_SCHEMA_URL),
    version: Type.Literal(OBSERVATION_SCHEMA_VERSION),
    semconvPin: Type.Literal(SEMCONV_GENAI_COMMIT),
    traceId: Type.String({ minLength: 32, maxLength: 32 }),
    runId: Type.String({ minLength: 1 }),
    kind: Type.String({ minLength: 1 }),
    operation: Type.String({ minLength: 1 }),
    startUnixNano: Type.Integer({ minimum: 0 }),
    endUnixNano: Type.Integer({ minimum: 0 }),
    status: Type.Union([Type.Literal("ok"), Type.Literal("error")]),
    spans: Type.Array(ObservationSpanSchema),
    evaluations: Type.Array(EvaluationObservationSchema),
    scores: Type.Array(ScoreObservationSchema),
    attributes: AttributesSchema,
  },
  { additionalProperties: false },
);

export type EvaluationObservation = Static<typeof EvaluationObservationSchema>;

const OBSERVATION_SQL = `
CREATE TABLE IF NOT EXISTS observability_traces (
  trace_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- trace/session/client attribution columns.
  -- injected_trace_id: external W3C 32-hex carried by hook/CLI/server; falls back to randomUUID.
  -- session_id: file/env-sourced session grouping anchor (NULL for MCP stateless path).
  -- client_id: Railway-mapped MCP client identity (NULL for hook/CLI paths).
  injected_trace_id TEXT,
  session_id TEXT,
  client_id TEXT
);

CREATE TABLE IF NOT EXISTS observability_spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  kind TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  attributes_json TEXT NOT NULL,
  events_json TEXT NOT NULL,
  links_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS observability_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  name TEXT NOT NULL,
  score_value REAL,
  score_label TEXT,
  explanation TEXT,
  response_id TEXT,
  evaluated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observability_scores (
  trace_id TEXT NOT NULL,
  rubric_item TEXT NOT NULL,
  value REAL NOT NULL,
  label TEXT,
  PRIMARY KEY (trace_id, rubric_item)
);

CREATE INDEX IF NOT EXISTS idx_observability_spans_trace ON observability_spans(trace_id);
CREATE INDEX IF NOT EXISTS idx_observability_evaluations_trace ON observability_evaluations(trace_id);
-- the three attribution indexes live in migrateObservationSchema
-- (not in OBSERVATION_SQL) so the v1-migration path can add the columns BEFORE
-- the indexes that reference them. CREATE INDEX IF NOT EXISTS is idempotent so
-- re-running migration on a fresh-create DB still produces the same set.
`;

// span-attribute patch carrying session/client identifiers so
// exporters (OTLP) observe the same values that the trace store columns hold.
// Empty values are skipped to keep the JSON payload compact.
function attributionAttributePatch(sessionId: string, clientId: string): ObservationAttributes {
  const out: ObservationAttributes = {};
  if (sessionId) out["anysearch.session_id"] = sessionId;
  if (clientId) out["anysearch.client_id"] = clientId;
  return out;
}

// pull a single string attribute out of an arbitrary record.
// Used by recordEvaluationTrace to forward session_id / client_id when the
// caller has embedded them in attributes (e.g. via the observeTool helper).
function extractString(attrs: ObservationAttributes | undefined, key: string): string | undefined {
  const v = attrs?.[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

// versioned schema migration for the observation trace store.
// PRAGMA user_version is the source of truth. Two paths converge on the same
// column + index set:
// v0 (brand-new DB) -> the v3 CREATE TABLEs + indexes above; user_version = 3.
// v1/v2 (legacy DB) -> BEGIN; the missing attribution columns; the v3 span
// link column; CREATE INDEX IF NOT EXISTS x 3; user_version = 3; COMMIT.
// Fresh-create and migration MUST produce identical column/index sets; the
// integration test (session-id-propagation.test.ts) locks the trace table with
// PRAGMA table_info / PRAGMA index_list snapshots.
function migrateObservationSchema(db: Database.Database): void {
  const current = (db.pragma("user_version", { simple: true }) as number) | 0;
  if (current >= OBSERVATION_USER_VERSION) return;
  // One pass from any older version to the current one: each step checks
  // PRAGMA table_info first, so re-running on a partly-migrated DB is a no-op
  // and the outcome always matches the fresh-create schema.
  const tx = db.transaction((): void => {
    // ADD COLUMN is idempotent-safe: ALTER TABLE errors if column exists; we use
    // PRAGMA table_info to skip duplicates instead of relying on try/catch.
    const cols = db.prepare("PRAGMA table_info(observability_traces)").all() as Array<{ name: string }>;
    const have = new Set(cols.map((c) => c.name));
    if (!have.has("injected_trace_id")) {
      db.exec("ALTER TABLE observability_traces ADD COLUMN injected_trace_id TEXT");
    }
    if (!have.has("session_id")) {
      db.exec("ALTER TABLE observability_traces ADD COLUMN session_id TEXT");
    }
    if (!have.has("client_id")) {
      db.exec("ALTER TABLE observability_traces ADD COLUMN client_id TEXT");
    }
    // v3: span links (cross-trace references) get their own column alongside
    // the trace payload, matching the fresh-create schema.
    const spanCols = db.prepare("PRAGMA table_info(observability_spans)").all() as Array<{ name: string }>;
    if (!spanCols.some((c) => c.name === "links_json")) {
      db.exec("ALTER TABLE observability_spans ADD COLUMN links_json TEXT NOT NULL DEFAULT '[]'");
    }
    // CREATE INDEX IF NOT EXISTS is idempotent and safe to re-run.
    db.exec("CREATE INDEX IF NOT EXISTS idx_observability_traces_injected_trace ON observability_traces(injected_trace_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_observability_traces_session ON observability_traces(session_id) WHERE session_id IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_observability_traces_client ON observability_traces(client_id) WHERE client_id IS NOT NULL");
    db.pragma(`user_version = ${OBSERVATION_USER_VERSION}`);
  });
  tx.immediate();
}

// Railway PR #885 clientInfo -> client_id mapping. Unknown
// clientInfo.name values (or empty input) collapse to "mcp_unknown"; the function
// never throws so MCP fail-open is preserved.
export function mapMcpClientId(rawName: string | null | undefined): string {
  if (!rawName) return "mcp_unknown";
  // Match longest-prefix-first to avoid losing specificity (e.g. "Visual Studio
  // Code - Insiders" must beat a bare "Visual Studio Code" prefix).
  const table: Array<[RegExp | string, string]> = [
    ["claude-ai", "claude_code"],
    ["codex-mcp-client", "codex"],
    ["continue-client", "continue_dev"],
    ["Cline", "cline"],
    [/^Visual Studio Code(\s|-|$)/, "vscode_copilot"],
    ["windsurf", "windsurf"],
    ["cursor", "cursor"],
  ];
  for (const [pattern, mapped] of table) {
    if (typeof pattern === "string" ? rawName === pattern : pattern.test(rawName)) return mapped;
  }
  return "mcp_unknown";
}

/** 某家客户端最近一次真的来过：时间 + 那条 trace。 */
export interface ClientActivityEvidence {
  traceId: string;
  /** trace 结束时间，ISO 字符串。 */
  lastSeen: string;
  operation: string;
}

/** 账本里查不到时，缺的是哪一环；调用方按这个说人话，别把原因都推给「没写过」。 */
export type ClientActivityMissing =
  | "no-db"
  | "db-error"
  | "no-table"
  | "old-schema"
  | "bad-row"
  | "no-row";

export type ClientActivityLookup =
  | ({ found: true } & ClientActivityEvidence)
  | { found: false; reason: ClientActivityMissing };

/**
 * 账本里这个 client_id 最近写过的一行，直接从文件只读打开，不走 store 构造器
 * （doctor 不该为了回答「这家宿主真的来过吗」就去迁移或做备份）。
 *
 * Design: hook / CLI 路径的 client_id 是 NULL——hook 永远查不到证据；
 * 查不到时按 ClientActivityMissing 说清缺哪一环，别都推给「没写过」；查不到不冒充失败。
 */
export function readLatestClientActivityFile(
  dbPath: string,
  clientId: string,
): ClientActivityLookup {
  let db: Database.Database;
  try {
    db = openDatabase(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    // 打开失败后才判文件在不在：之前 stat 通过、打开时被删或换掉，也能说对。
    return { found: false, reason: existsSync(dbPath) ? "db-error" : "no-db" };
  }
  try {
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'observability_traces'",
    ).get();
    if (!table) return { found: false, reason: "no-table" };
    if (!tableHasColumns(db, "observability_traces", ["trace_id", "operation", "payload_json", "client_id"])) {
      return { found: false, reason: "old-schema" };
    }
    const row = db.prepare(
      "SELECT trace_id AS traceId, operation, payload_json AS payload FROM observability_traces " +
        "WHERE client_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(clientId) as { traceId: string; operation: string; payload: string } | undefined;
    if (!row) return { found: false, reason: "no-row" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      return { found: false, reason: "bad-row" };
    }
    if (parsed === null || typeof parsed !== "object" || !("endUnixNano" in parsed)) {
      return { found: false, reason: "bad-row" };
    }
    const endUnixNano = parsed.endUnixNano;
    if (typeof endUnixNano !== "number" || !Number.isFinite(endUnixNano) || endUnixNano <= 0) {
      return { found: false, reason: "bad-row" };
    }
    const seen = new Date(Math.round(endUnixNano / 1_000_000));
    if (Number.isNaN(seen.getTime())) return { found: false, reason: "bad-row" };
    return { found: true, traceId: row.traceId, lastSeen: seen.toISOString(), operation: row.operation };
  } catch {
    return { found: false, reason: "db-error" };
  } finally {
    db.close();
  }
}

// generate a W3C TraceContext 32-hex trace id. Validation happens at
// parse time (parseAndValidateTraceparent); generation is always randomUUID with
// dashes stripped.
export function generateTraceIdHex(): string {
  return randomUUID().replace(/-/g, "");
}

function nowUnixNano(): number {
  return Date.now() * 1_000_000;
}

function cleanAttributes(
  attributes: ObservationAttributes | SpanAttributes | undefined,
): ObservationAttributes {
  const out: ObservationAttributes = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    // Custom fields never claim the volatile external namespace.
    if (key.startsWith("gen_ai.")) continue;
    // A linked span keeps the attributes it had when the link was added, so
    // array values are copied — a later mutation by the caller must not reach
    // the stored record.
    if (Array.isArray(value)) {
      out[key] = [...value] as ObservationAttributeValue;
      continue;
    }
    if (value !== undefined) out[key] = value as ObservationAttributeValue;
  }
  return out;
}

function statusFromError(error: unknown): SpanStatus {
  if (error instanceof Error) {
    return { status: "error", error: { name: error.name, message: error.message } };
  }
  return { status: "error", error: { name: "Error", message: String(error) } };
}

function toErrorRecord(status: SpanStatus): { name: string; message: string } | undefined {
  return status.status === "error" && status.error ? status.error : undefined;
}

class ObservationSpanNode implements TelemetrySpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly kind: ObservationKind;
  readonly operation: string;
  readonly startUnixNano: number;
  readonly attributes: ObservationAttributes;
  readonly events: ObservationEvent[] = [];
  readonly links: ObservationLink[] = [];
  /**
   * A finished span stays linkable: only a custom session dir makes spans
   * reachable, so an adapter that injects nothing forces every link to fall
   * back to attributes. Carrying own W3C ids here means addLink can read a
   * target's identity even after the target ended, without a global registry.
   */
  readonly propagation: TelemetryPropagation = {
    inject: (context: TelemetryContext): TelemetryCarrier | undefined => {
      const node = context as unknown as { traceId?: string; spanId?: string };
      if (typeof node.traceId !== "string" || typeof node.spanId !== "string") return undefined;
      return { traceparent: "00-" + node.traceId + "-" + node.spanId + "-01" };
    },
    extract: () => this,
  };
  private settled = false;
  private endUnixNano: number;
  private status: SpanStatus = { status: "ok" };

  constructor(
    traceId: string,
    spanId: string,
    parentSpanId: string | null,
    kind: ObservationKind,
    operation: string,
    attributes: ObservationAttributes | SpanAttributes,
  ) {
    this.traceId = traceId;
    this.spanId = spanId;
    this.parentSpanId = parentSpanId;
    this.kind = kind;
    this.operation = operation;
    this.startUnixNano = nowUnixNano();
    this.endUnixNano = this.startUnixNano;
    this.attributes = cleanAttributes(attributes);
  }

  addEvent(name: string, attributes: SpanAttributes = {}): void {
    if (this.settled) return;
    this.events.push({ name, attributes: cleanAttributes(attributes) });
  }

  setAttributes(attributes: SpanAttributes): void {
    if (this.settled) return;
    Object.assign(this.attributes, cleanAttributes(attributes));
  }

  setStatus(status: SpanStatus): void {
    if (this.settled) return;
    this.status = status;
  }

  // pi-telemetry 1.5.1 added SpanLink to the adapter contract. The context is
  // opaque, so the persisted form keeps the propagation carrier when one can be
  // injected (e.g. traceparent) plus the link attributes.
  addLink(link: SpanLink): void {
    if (this.settled) return;
    let carrier: Record<string, string> | undefined;
    try {
      carrier = link.context?.propagation?.inject(link.context) ?? undefined;
    } catch { /* fail-open: keep the attributes */ }
    this.links.push({
      ...(carrier && Object.keys(carrier).length > 0 ? { carrier } : {}),
      attributes: cleanAttributes(link.attributes ?? {}),
    });
  }

  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    const child = new ObservationSpanNode(
      this.traceId,
      randomUUID().replace(/-/g, "").slice(0, 16),
      this.spanId,
      this.kind,
      options.name,
      options.attributes ?? {},
    );
    this.childSpans.push(child);
    for (const link of options.links ?? []) child.addLink(link);
    try {
      const result = callback(child);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        return Promise.resolve(result).then(
          (value) => {
            child.finish({ status: "ok" });
            return value;
          },
          (error: unknown) => {
            child.finish(statusFromError(error));
            throw error;
          },
        );
      }
      child.finish({ status: "ok" });
      return Promise.resolve(result);
    } catch (error) {
      child.finish(statusFromError(error));
      return Promise.reject(error);
    }
  }

  private readonly childSpans: ObservationSpanNode[] = [];

  finish(status: SpanStatus): void {
    if (this.settled) return;
    this.settled = true;
    this.endUnixNano = nowUnixNano();
    this.status = this.status.status === "error" ? this.status : status;
  }

  isSettled(): boolean {
    return this.settled;
  }

  statusValue(): "ok" | "error" {
    return this.status.status;
  }

  toSpans(): ObservationSpan[] {
    return [
      this.toSpan(),
      ...this.childSpans.flatMap((child) => child.toSpans()),
    ];
  }

  private toSpan(): ObservationSpan {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      kind: this.kind,
      operation: this.operation,
      startUnixNano: this.startUnixNano,
      endUnixNano: this.endUnixNano,
      status: this.status.status,
      attributes: { ...this.attributes },
      events: this.events.map((event) => ({
        name: event.name,
        attributes: { ...event.attributes },
      })),
      links: this.links.map((link) => ({
        ...(link.carrier ? { carrier: { ...link.carrier } } : {}),
        attributes: { ...link.attributes },
      })),
      ...(toErrorRecord(this.status) ? { error: toErrorRecord(this.status) } : {}),
    };
  }
}

function mapAttributeValue(value: ObservationAttributeValue) {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "number") return { doubleValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) return { arrayValue: { values: value.map((item) => ({ stringValue: item })) } };
    if (value.every((item) => typeof item === "number")) return { arrayValue: { values: value.map((item) => ({ doubleValue: item })) } };
    return { arrayValue: { values: value.map((item) => ({ boolValue: item })) } };
  }
  return { stringValue: String(value) };
}

function mapSpanToOtlp(span: ObservationSpan): Record<string, unknown> {
  const attributes: Record<string, unknown>[] = [];
  const provider = span.attributes["anysearch.provider"];
  const model = span.attributes["anysearch.model"];
  const inputTokens = span.attributes["anysearch.input_tokens"];
  const outputTokens = span.attributes["anysearch.output_tokens"];
  if (typeof provider === "string") {
    attributes.push({ key: "gen_ai.provider.name", value: { stringValue: provider } });
    attributes.push({ key: "gen_ai.system", value: { stringValue: provider } });
  }
  if (typeof model === "string") attributes.push({ key: "gen_ai.request.model", value: { stringValue: model } });
  if (typeof inputTokens === "number") {
    attributes.push({ key: "gen_ai.usage.input_tokens", value: { doubleValue: inputTokens } });
    attributes.push({ key: "gen_ai.usage.prompt_tokens", value: { doubleValue: inputTokens } });
  }
  if (typeof outputTokens === "number") {
    attributes.push({ key: "gen_ai.usage.output_tokens", value: { doubleValue: outputTokens } });
    attributes.push({ key: "gen_ai.usage.completion_tokens", value: { doubleValue: outputTokens } });
  }
  for (const [key, value] of Object.entries(span.attributes)) {
    if (key.startsWith("gen_ai.")) continue;
    if (value !== undefined) attributes.push({ key, value: mapAttributeValue(value) });
  }
  const events = span.events.map((event) => ({
    name: event.name,
    attributes: Object.entries(event.attributes).map(([key, value]) => ({
      key,
      value: mapAttributeValue(value!),
    })),
  }));
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.operation,
    startTimeUnixNano: span.startUnixNano,
    endTimeUnixNano: span.endUnixNano,
    attributes,
    events,
    ...(span.links && span.links.length > 0
      ? {
          // An OTLP link without valid trace/span ids is invalid, so only links
          // whose carrier yields a W3C 32-hex trace id and 16-hex span id are
          // exported; the rest stay in the local record with their attributes.
          links: span.links.flatMap((link) => {
            const parts = link.carrier?.traceparent?.split("-") ?? [];
            const traceId = parts[1];
            const spanId = parts[2];
            if (!traceId || !spanId) return [];
            // W3C: both ids are lowercase hex of fixed width, and neither may
            // be all zeros. A zero id is not a link target, it is a "no id"
            // marker, so exporting it would emit an invalid OTLP link.
            if (!/^[0-9a-f]{32}$/.test(traceId) || !/^[0-9a-f]{16}$/.test(spanId)) return [];
            if (/^0{32}$/.test(traceId) || /^0{16}$/.test(spanId)) return [];
            return [{
              traceId,
              spanId,
              attributes: Object.entries(link.attributes).map(([key, value]) => ({ key, value: mapAttributeValue(value!) })),
            }];
          }),
        }
      : {}),
    status: { code: span.status === "ok" ? 1 : 2 },
  };
}

export function mapTraceToOtlp(trace: ObservationTrace): Record<string, unknown> {
  const evalEvents = trace.evaluations.map((evaluation) => ({
    name: "gen_ai.evaluation.result",
    attributes: [
      { key: "gen_ai.evaluation.name", value: { stringValue: evaluation.name } },
      ...(evaluation.scoreValue !== undefined ? [{ key: "gen_ai.evaluation.result.score.value", value: { doubleValue: evaluation.scoreValue } }] : []),
      ...(evaluation.scoreLabel !== undefined ? [{ key: "gen_ai.evaluation.result.score.label", value: { stringValue: evaluation.scoreLabel } }] : []),
      ...(evaluation.explanation !== undefined ? [{ key: "gen_ai.evaluation.result.explanation", value: { stringValue: evaluation.explanation } }] : []),
      ...(evaluation.responseId !== undefined ? [{ key: "gen_ai.response.id", value: { stringValue: evaluation.responseId } }] : []),
    ],
  }));
  const spans = trace.spans.map((span) => mapSpanToOtlp(span));
  if (evalEvents.length > 0 && spans.length > 0) {
    spans[0] = { ...(spans[0] as Record<string, unknown>), events: [...(spans[0] as { events: unknown[] }).events, ...evalEvents] };
  }
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: "anysearch" } }] },
      scopeSpans: [{ scope: { name: "anysearch" }, spans }],
    }],
  };
}

export class SqliteObservationStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    // #310: snapshot-before-assembly, same rule as the session store (see the
    // import comment). Runs before the WAL pragma below, which is the first
    // physical write this constructor performs.
    ensurePreMigrationBackup(dbPath);
    // tracked opener: registered with the store teardown registry so an exit
    // path that drains it cannot leave a live native handle behind (#183).
    this.db = openDatabase(dbPath, { timeout: 5000 });
    // #257 cold start: same bounded retry policy as SessionStore (see
    // sqlite-init.ts). Its own deadline, because createEngine() opens this store
    // after the session store and the second one must still get its own window.
    const initDeadline = beginInit(this.db);
    withInitBusyRetry("journal_mode", () => this.db.pragma("journal_mode = WAL"), initDeadline);
    this.db.pragma("synchronous = NORMAL");
    withInitBusyRetry("observation schema", () => execDdlAtomically(this.db, OBSERVATION_SQL), initDeadline);
    // bring v0/v1 stores up to OBSERVATION_USER_VERSION.
    withInitBusyRetry("observation migrate", () => migrateObservationSchema(this.db), initDeadline);
    // restored for ordinary traffic, matching the pre-#257 contract. On failure
    // the constructor throws, this handle is never used again, and the teardown
    // registry just closes it.
    endInit(this.db);
  }

  close(): void {
    this.db.close();
  }

  async recordOperation<T>(
    options: {
      runId?: string;
      kind: ObservationKind;
      operation: string;
      attributes?: ObservationAttributes;
      // externally-supplied IDs win; absent values fall
      // back to randomUUID() (traceId) or "" (sessionId/clientId) to preserve
      // the legacy call sites that pass nothing.
      traceId?: string;
      sessionId?: string;
      clientId?: string;
    },
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    const runId = options.runId ?? randomUUID();
    // traceId: caller-supplied 32-hex wins; otherwise random 32-hex.
    const traceId = (options.traceId && options.traceId.length === 32) ? options.traceId : randomUUID().replace(/-/g, "");
    const spanId = randomUUID().replace(/-/g, "").slice(0, 16);
    const sessionId = options.sessionId ?? "";
    const clientId = options.clientId ?? "";
    // Span attributes carry the same trio so downstream exporters (OTLP) see them.
    const attrMerge = { ...(options.attributes ?? {}), ...attributionAttributePatch(sessionId, clientId) };
    const root = new ObservationSpanNode(traceId, spanId, null, options.kind, options.operation, attrMerge);
    const startUnixNano = nowUnixNano();
    let status: "ok" | "error" = "ok";
    try {
      const result = callback(root);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        return await (result as Promise<T>).then((value) => {
          root.finish({ status: "ok" });
          return value;
        });
      }
      root.finish({ status: "ok" });
      return result;
    } catch (error) {
      root.finish(statusFromError(error));
      throw error;
    } finally {
      if (!root.isSettled()) root.finish({ status: "ok" });
      status = root.statusValue();
      const trace: ObservationTrace = {
        schema: OBSERVATION_SCHEMA_URL,
        version: OBSERVATION_SCHEMA_VERSION,
        semconvPin: SEMCONV_GENAI_COMMIT,
        traceId,
        runId,
        kind: options.kind,
        operation: options.operation,
        startUnixNano,
        endUnixNano: nowUnixNano(),
        status,
        spans: root.toSpans(),
        evaluations: [],
        scores: [],
        attributes: cleanAttributes(attrMerge),
      };
      this.persistTrace(trace, { sessionId, clientId, traceId });
    }
  }

  recordEvaluationTrace(input: {
    runId?: string;
    name: string;
    attributes?: ObservationAttributes;
    evaluation: Omit<EvaluationObservationInput, "traceId" | "spanId" | "evaluationId" | "evaluatedAt">;
    scores?: ScoreObservationInput[];
  }): ObservationTrace {
    const runId = input.runId ?? randomUUID();
    const traceId = randomUUID().replace(/-/g, "");
    const spanId = randomUUID().replace(/-/g, "").slice(0, 16);
    const startUnixNano = nowUnixNano();
    const evaluation: EvaluationObservationInput = {
      traceId,
      spanId,
      evaluationId: randomUUID(),
      name: input.evaluation.name,
      ...(input.evaluation.scoreValue !== undefined ? { scoreValue: input.evaluation.scoreValue } : {}),
      ...(input.evaluation.scoreLabel !== undefined ? { scoreLabel: input.evaluation.scoreLabel } : {}),
      ...(input.evaluation.explanation !== undefined ? { explanation: input.evaluation.explanation } : {}),
      ...(input.evaluation.responseId !== undefined ? { responseId: input.evaluation.responseId } : {}),
      evaluatedAt: new Date().toISOString(),
    };
    const trace: ObservationTrace = {
      schema: OBSERVATION_SCHEMA_URL,
      version: OBSERVATION_SCHEMA_VERSION,
      semconvPin: SEMCONV_GENAI_COMMIT,
      traceId,
      runId,
      kind: "evaluate",
      operation: input.name,
      startUnixNano,
      endUnixNano: nowUnixNano(),
      status: "ok",
      spans: [{
        traceId,
        spanId,
        parentSpanId: null,
        kind: "evaluate",
        operation: input.name,
        startUnixNano,
        endUnixNano: nowUnixNano(),
        status: "ok",
        attributes: cleanAttributes(input.attributes),
        events: [],
      }],
      evaluations: [evaluation],
      scores: input.scores ?? [],
      attributes: cleanAttributes(input.attributes),
    };
    // Evaluation spans are audit-only and rarely carry session/client; the columns
    // stay NULL unless the caller threads them in via attributes metadata. (MCP
    // fail-open: passing nothing leaves columns NULL.)
    this.persistTrace(trace, {
      sessionId: extractString(input.attributes, "anysearch.session_id"),
      clientId: extractString(input.attributes, "anysearch.client_id"),
    });
    return trace;
  }

  // SELECT-back verification of the attribution columns. Used by
  // integration tests to close the OPA #6905 gap (fields defined but never
  // persisted). Returns null when the runId is missing.
  readAttribution(runId: string): { traceId: string; sessionId: string | null; clientId: string | null } | undefined {
    const row = this.db.prepare(
      "SELECT trace_id AS traceId, session_id AS sessionId, client_id AS clientId FROM observability_traces WHERE run_id = ?",
    ).get(runId) as { traceId: string; sessionId: string | null; clientId: string | null } | undefined;
    return row;
  }

  // schema introspection for migration parity tests.
  describeSchema(): { userVersion: number; columns: string[]; indexes: string[] } {
    const userVersion = (this.db.pragma("user_version", { simple: true }) as number) | 0;
    const cols = (this.db.prepare("PRAGMA table_info(observability_traces)").all() as Array<{ name: string }>).map((c) => c.name);
    const indexes = (this.db.prepare("PRAGMA index_list(observability_traces)").all() as Array<{ name: string }>).map((i) => i.name);
    return { userVersion, columns: cols, indexes };
  }

  getTrace(runId: string): ObservationTrace | undefined {
    const row = this.db.prepare("SELECT payload_json FROM observability_traces WHERE run_id = ?").get(runId) as { payload_json: string } | undefined;
    if (!row) return undefined;
    const parsed = JSON.parse(row.payload_json) as ObservationTrace;
    return Value.Check(ObservationTraceSchema, parsed) ? parsed : undefined;
  }

  exportOtlp(runId: string): Record<string, unknown> | undefined {
    const trace = this.getTrace(runId);
    return trace ? mapTraceToOtlp(trace) : undefined;
  }

  // persistTrace now also writes the three attribution columns.
  // attribution.sessionId/clientId/traceId are sourced from the call site (CLI /
  // hook / MCP) and persist alongside the payload_json so SELECT by column works
  // without parsing the JSON. Empty values map to NULL (MCP session_id path).
  private persistTrace(
    trace: ObservationTrace,
    attribution?: { sessionId?: string; clientId?: string; traceId?: string },
  ): void {
    if (!Value.Check(ObservationTraceSchema, trace)) throw new Error("invalid observation trace");
    const payload = JSON.stringify(trace);
    const sessionId = (attribution?.sessionId && attribution.sessionId.length > 0) ? attribution.sessionId : null;
    const clientId = (attribution?.clientId && attribution.clientId.length > 0) ? attribution.clientId : null;
    // injected_trace_id equals trace.traceId; we write it explicitly so the column
    // carries the external-supplied value (or the internally-generated one).
    const injected = (attribution?.traceId && attribution.traceId.length === 32) ? attribution.traceId : trace.traceId;
    this.db.prepare(
      "INSERT OR IGNORE INTO observability_traces (trace_id, run_id, kind, operation, status, payload_json, injected_trace_id, session_id, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(trace.traceId, trace.runId, trace.kind, trace.operation, trace.status, payload, injected, sessionId, clientId);
    const insertSpan = this.db.prepare(
      "INSERT OR IGNORE INTO observability_spans (span_id, trace_id, parent_span_id, kind, operation, status, attributes_json, events_json, links_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const span of trace.spans) {
      insertSpan.run(span.spanId, span.traceId, span.parentSpanId, span.kind, span.operation, span.status, JSON.stringify(span.attributes), JSON.stringify(span.events), JSON.stringify(span.links ?? []));
    }
    const insertEvaluation = this.db.prepare(
      "INSERT OR IGNORE INTO observability_evaluations (evaluation_id, trace_id, span_id, name, score_value, score_label, explanation, response_id, evaluated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const evaluation of trace.evaluations) {
      insertEvaluation.run(evaluation.evaluationId, evaluation.traceId, evaluation.spanId, evaluation.name, evaluation.scoreValue ?? null, evaluation.scoreLabel ?? null, evaluation.explanation ?? null, evaluation.responseId ?? null, evaluation.evaluatedAt);
    }
    const insertScore = this.db.prepare(
      "INSERT OR IGNORE INTO observability_scores (trace_id, rubric_item, value, label) VALUES (?, ?, ?, ?)",
    );
    for (const score of trace.scores) insertScore.run(trace.traceId, score.rubricItem, score.value, score.label ?? null);
  }
}

export function observationRunId(input: unknown): string {
  return typeof input === "string" && input.length > 0 ? input : randomUUID();
}
