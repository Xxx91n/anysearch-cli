import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  SqliteObservationStore,
  OBSERVATION_TESTED_WITH,
  SEMCONV_GENAI_COMMIT,
  readLatestClientActivityFile,
} from "../src/observation";

const dir = mkdtempSync(join(tmpdir(), "ans-observation-"));
const store = new SqliteObservationStore(join(dir, "trace.db"));

try {
  const runId = "demo-run";
  const value = await store.recordOperation(
    {
      runId,
      kind: "retrieve",
      operation: "demo.retrieve",
      attributes: {
        "anysearch.provider": "exa",
        "anysearch.model": "demo",
        "anysearch.output_tokens": 3,
        "gen_ai.system": "must-not-claim",
      },
    },
    async (span) => {
      span.addEvent("anysearch.search.started", { "anysearch.mode": "fast" });
      return 7;
    },
  );
  assert.equal(value, 7);

  const trace = store.getTrace(runId);
  assert.ok(trace);
  assert.equal(trace.semconvPin, SEMCONV_GENAI_COMMIT);
  assert.equal(trace.spans.length, 1);
  assert.equal(trace.spans[0]!.attributes["anysearch.provider"], "exa");
  assert.equal(trace.spans[0]!.attributes["gen_ai.system"], undefined);
  assert.equal(trace.spans[0]!.events[0]!.name, "anysearch.search.started");

  // runId replay is idempotent.
  await store.recordOperation(
    { runId, kind: "retrieve", operation: "demo.retrieve.replay" },
    async () => 8,
  );
  const replay = store.getTrace(runId);
  assert.equal(replay?.operation, "demo.retrieve");

  const otlp = store.exportOtlp(runId);
  assert.ok(otlp);
  const resourceSpans = (otlp as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ attributes: Array<{ key: string }> }> }> }> }).resourceSpans;
  const attributes = resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes.map((item) => item.key);
  assert.ok(attributes.includes("gen_ai.provider.name"));
  assert.ok(attributes.includes("gen_ai.system"));
  assert.ok(attributes.includes("gen_ai.usage.output_tokens"));
  assert.ok(attributes.includes("anysearch.provider"));
  const firstSpan = resourceSpans[0]!.scopeSpans[0]!.spans[0]! as unknown as { spanId: string; status: { code: number } };
  assert.equal(firstSpan.spanId.length, 16, "span_id is 8 bytes / 16 hex");
  assert.equal(firstSpan.status.code, 1, "ok status maps to OTLP STATUS_CODE_OK");

  const evalRunId = "demo-eval";
  store.recordEvaluationTrace({
    runId: evalRunId,
    name: "memory-eval",
    evaluation: { name: "memory-eval", scoreValue: 1, scoreLabel: "pass" },
    scores: [{ rubricItem: "passRate", value: 1 }],
    attributes: { "eval.datasetFingerprint": "0123456789abcdef" },
  });
  const evalTrace = store.getTrace(evalRunId);
  assert.ok(evalTrace);
  assert.equal(evalTrace.evaluations[0]!.name, "memory-eval");
  const evalOtlp = store.exportOtlp(evalRunId) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ events: Array<{ name: string }> }> }> }> };
  assert.equal(evalOtlp.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.events[0]!.name, "gen_ai.evaluation.result");

  await store.recordOperation(
    { runId: "demo-client", kind: "mcp", operation: "tools/call", clientId: "claude_code" },
    async () => true,
  );
  const evidence = readLatestClientActivityFile(join(dir, "trace.db"), "claude_code");
  if (!evidence.found) assert.fail("client_id 写过就该查得到");
  assert.equal(evidence.operation, "tools/call");
  assert.ok(Number.isFinite(Date.parse(evidence.lastSeen)), "要带可解析的最近时间");
  assert.deepEqual(
    readLatestClientActivityFile(join(dir, "trace.db"), "codex"),
    { found: false, reason: "no-row" },
    "没写过就是没证据",
  );
  assert.deepEqual(
    readLatestClientActivityFile(join(dir, "missing.db"), "claude_code"),
    { found: false, reason: "db-error" },
    "没有库也不能抛",
  );

  const oldDbPath = join(dir, "old.db");
  const oldDb = new Database(oldDbPath);
  oldDb.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL)");
  oldDb.prepare("INSERT INTO observability_traces (trace_id, operation, payload_json) VALUES (?, ?, ?)")
    .run("old", "tools/call", JSON.stringify({ endUnixNano: 1_000_000 }));
  oldDb.close();
  assert.deepEqual(
    readLatestClientActivityFile(oldDbPath, "claude_code"),
    { found: false, reason: "old-schema" },
    "旧库缺列时如实说旧 schema，不能抛",
  );

  const emptyDbPath = join(dir, "empty.db");
  const emptyDb = new Database(emptyDbPath);
  emptyDb.close();
  assert.deepEqual(
    readLatestClientActivityFile(emptyDbPath, "claude_code"),
    { found: false, reason: "no-table" },
    "库建了但观测表还没建时如实说",
  );

  const notSqlitePath = join(dir, "not-sqlite.db");
  writeFileSync(notSqlitePath, "this is not sqlite", "utf8");
  assert.deepEqual(
    readLatestClientActivityFile(notSqlitePath, "claude_code"),
    { found: false, reason: "query-error" },
    "文件不是 SQLite 时能打开、查询失败，报 query-error，不冒充坏行",
  );

  const lockedPath = join(dir, "locked.db");
  const locked = new Database(lockedPath);
  locked.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL, client_id TEXT)");
  locked.exec("BEGIN EXCLUSIVE");
  try {
    assert.deepEqual(
      readLatestClientActivityFile(lockedPath, "claude_code"),
      { found: false, reason: "query-error" },
      "库打得开但查询被锁时，和打不开分开报",
    );
  } finally {
    locked.exec("ROLLBACK");
    locked.close();
  }

  const badDbPath = join(dir, "bad.db");
  const badDb = new Database(badDbPath);
  badDb.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL, client_id TEXT)");
  badDb.prepare("INSERT INTO observability_traces (trace_id, operation, payload_json, client_id) VALUES (?, ?, ?, ?)")
    .run("bad", "tools/call", "not-json", "claude_code");
  badDb.close();
  assert.deepEqual(
    readLatestClientActivityFile(badDbPath, "claude_code"),
    { found: false, reason: "bad-row" },
    "坏 payload 如实说读不出来，不能抛",
  );

  assert.equal(OBSERVATION_TESTED_WITH.length, 4);
  console.log("observation trace/eval round-trip: OK");
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
