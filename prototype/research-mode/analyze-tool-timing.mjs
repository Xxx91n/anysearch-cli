#!/usr/bin/env node
// PROTOTYPE analysis — show each assistant tool-call batch with the
// anysearch:tool-started timestamps and toolResult timestamps, so parallel vs
// sequential execution is visible from the PI session record.
// Usage: node analyze-tool-timing.mjs <session.jsonl>
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node analyze-tool-timing.mjs <session.jsonl>");
  process.exit(2);
}
const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

const batches = [];
let current = null;
for (let i = 0; i < entries.length; i++) {
  const entry = entries[i];
  if (entry.type === "message" && entry.message?.role === "assistant") {
    const calls = (entry.message.content ?? []).filter((b) => b?.type === "toolCall");
    if (calls.length > 0) {
      current = {
        assistantIndex: i,
        assistantAt: entry.timestamp,
        calls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
        started: [],
        results: [],
      };
      batches.push(current);
    }
    continue;
  }
  if (!current) continue;
  if (entry.type === "custom" && entry.customType === "anysearch:tool-started") {
    current.started.push({ at: entry.timestamp, id: entry.data?.id, name: entry.data?.name });
  } else if (entry.type === "message" && entry.message?.role === "toolResult") {
    current.results.push({ at: entry.timestamp, toolCallId: entry.message.toolCallId, name: entry.message.toolName });
  }
}

const ms = (a, b) => new Date(b).getTime() - new Date(a).getTime();
const out = batches.map((b) => {
  const starts = b.started.map((s) => new Date(s.at).getTime());
  const ends = b.results.map((r) => new Date(r.at).getTime());
  const startSpreadMs = starts.length > 1 ? Math.max(...starts) - Math.min(...starts) : 0;
  const firstStart = starts.length ? Math.min(...starts) : null;
  const lastEnd = ends.length ? Math.max(...ends) : null;
  const wallMs = firstStart !== null && lastEnd !== null ? lastEnd - firstStart : null;
  return {
    assistantIndex: b.assistantIndex,
    assistantAt: b.assistantAt,
    calls: b.calls.map((c) => ({ name: c.name, arguments: c.arguments })),
    started: b.started,
    results: b.results,
    startSpreadMs,
    wallMs,
    parallelByStartSpread: b.calls.length > 1 && startSpreadMs < 50,
  };
});
console.log(JSON.stringify({ file, batches: out }, null, 2));
