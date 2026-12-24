#!/usr/bin/env node
// PROTOTYPE analysis — parse one PI session JSONL and report:
//   P1: ledger line per assistant turn vs actual tool results, around compaction
//   P2: fetch page-budget hits and how many pages were still needed
// Usage: node analyze-session.mjs <session.jsonl>
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node analyze-session.mjs <session.jsonl>");
  process.exit(2);
}

const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("");
}

function parseToolResult(message) {
  const text = textOf(message);
  try {
    const outer = JSON.parse(text);
    const inner = typeof outer?.snippet === "string" ? JSON.parse(outer.snippet) : outer;
    return { outer, inner };
  } catch {
    return { outer: null, inner: null };
  }
}

const LEDGER_RE = /searches:\s*(\d+)\s*\|\s*angles:\s*(\d+)\s*\|\s*full reads:\s*(\d+)\s*\|\s*gaps:\s*([^\n]*)/;

const compactions = [];
const turns = [];
const toolResults = [];
const toolCallsById = new Map();
const seenSearchQueries = [];
const seenPages = new Set();
let searchResultsSeen = 0;
let fetchCallsSeen = 0;
let compactionsSeen = 0;

for (let i = 0; i < entries.length; i++) {
  const entry = entries[i];
  if (entry.type === "compaction") {
    compactionsSeen++;
    const preamble = entry.systemMessage?.sections?.preamble ?? "";
    compactions.push({
      index: i,
      timestamp: entry.timestamp,
      tokensBefore: entry.tokensBefore,
      summaryLength: (entry.summary ?? "").length,
      systemPromptHasProtocol: preamble.includes("Research mode protocol"),
    });
    continue;
  }
  if (entry.type !== "message") continue;
  const message = entry.message;
  const role = message?.role;
  if (role === "assistant") {
    const text = textOf(message);
    const match = LEDGER_RE.exec(text);
    const ledger = match
      ? { searches: Number(match[1]), angles: Number(match[2]), fullReads: Number(match[3]), gaps: match[4].trim() }
      : null;
    const calls = (message.content ?? []).filter((b) => b?.type === "toolCall").map((b) => {
      toolCallsById.set(b.id, { name: b.name, arguments: b.arguments });
      return { id: b.id, name: b.name, arguments: b.arguments };
    });
    const actual = {
      searches: searchResultsSeen,
      angles: new Set(seenSearchQueries).size,
      fullReads: seenPages.size,
    };
    const matches = ledger
      ? ledger.searches === actual.searches && ledger.angles === actual.angles && ledger.fullReads === actual.fullReads
      : null;
    turns.push({
      index: i,
      timestamp: entry.timestamp,
      stopReason: message.stopReason,
      usageTotalTokens: message.usage?.totalTokens ?? null,
      ledger,
      actual,
      matches,
      toolCalls: calls.map((c) => ({ name: c.name, arguments: c.arguments })),
      afterCompactions: compactionsSeen,
    });
    continue;
  }
  if (role === "toolResult") {
    const call = toolCallsById.get(message.toolCallId);
    const { inner } = parseToolResult(message);
    if (message.toolName === "search") {
      searchResultsSeen++;
      if (call?.arguments?.query) seenSearchQueries.push(String(call.arguments.query));
      toolResults.push({
        index: i,
        timestamp: entry.timestamp,
        tool: "search",
        query: call?.arguments?.query ?? null,
        resultCount: inner?.results?.length ?? null,
      });
    } else if (message.toolName === "fetch") {
      fetchCallsSeen++;
      const pages = inner?.pages ?? [];
      for (const page of pages) if (page?.url) seenPages.add(page.url);
      toolResults.push({
        index: i,
        timestamp: entry.timestamp,
        tool: "fetch",
        handles: call?.arguments?.handles ?? null,
        pagesReturned: pages.length,
        pagesRead: inner?.pagesRead ?? null,
        pagesRemaining: inner?.pagesRemaining ?? null,
        skipped: inner?.skipped ?? [],
        failures: inner?.failures?.length ?? null,
        notice: inner?.notice ?? null,
      });
    }
  }
}

const afterCompactionTurns = turns.filter((t) => t.afterCompactions > 0);
const p1 = {
  pass: afterCompactionTurns.length > 0 && afterCompactionTurns.every((t) => t.ledger && t.matches === true),
  compactions: compactions.length,
  afterCompactionTurns: afterCompactionTurns.map((t) => ({
    index: t.index,
    afterCompactions: t.afterCompactions,
    ledger: t.ledger,
    actual: t.actual,
    matches: t.matches,
  })),
  mismatches: turns.filter((t) => t.ledger && t.matches === false).map((t) => ({
    index: t.index,
    ledger: t.ledger,
    actual: t.actual,
  })),
  missingLedgerTurns: turns.filter((t) => !t.ledger).map((t) => t.index),
};

const fetchHits = toolResults.filter((r) => r.tool === "fetch" && (r.notice || (r.pagesRemaining === 0 && r.skipped.length > 0)));
const p2 = {
  hitPageBudget: fetchHits.length > 0,
  hits: fetchHits.map((r) => ({
    index: r.index,
    handles: r.handles,
    pagesReturned: r.pagesReturned,
    pagesRead: r.pagesRead,
    pagesRemaining: r.pagesRemaining,
    skippedCount: r.skipped.length,
    skippedUrls: r.skipped.map((s) => s.url),
    notice: r.notice,
  })),
  totalFetchCalls: fetchCallsSeen,
  totalPagesRead: seenPages.size,
  totalHandlesRequested: toolResults.filter((r) => r.tool === "fetch").reduce((n, r) => n + (r.handles?.length ?? 0), 0),
};

const firstUser = entries.find((e) => e.type === "message" && e.message?.role === "user");
const lastAssistant = [...entries].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
const firstTimestamp = entries.find((e) => e.timestamp)?.timestamp;
const lastTimestamp = [...entries].reverse().find((e) => e.timestamp)?.timestamp;
const ms = (a, b) => (a && b ? new Date(b).getTime() - new Date(a).getTime() : null);

const report = {
  file,
  entries: entries.length,
  model: entries.find((e) => e.type === "model_change")?.modelId ?? null,
  timing: {
    firstEntryAt: firstTimestamp,
    userAt: firstUser?.timestamp ?? null,
    finalAssistantAt: lastAssistant?.timestamp ?? null,
    lastEntryAt: lastTimestamp,
    agentDurationMs: ms(firstUser?.timestamp, lastAssistant?.timestamp),
    totalDurationMs: ms(firstTimestamp, lastTimestamp),
    under300s: ms(firstUser?.timestamp, lastAssistant?.timestamp) < 300000,
  },
  compactions,
  turns,
  toolResults,
  totals: {
    searchCalls: searchResultsSeen,
    distinctQueries: new Set(seenSearchQueries).size,
    fetchCalls: fetchCallsSeen,
    uniquePages: seenPages.size,
    compactions: compactions.length,
  },
  p1,
  p2,
};

console.log(JSON.stringify(report, null, 2));
