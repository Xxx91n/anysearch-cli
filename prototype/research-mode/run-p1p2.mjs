#!/usr/bin/env node
// PROTOTYPE runner — one real `ans chat` run with the research-mode protocol
// loaded from fixture/domains/research.toml, then analyze the PI session record.
//
// Usage (from repo root, after `pnpm -C apps/cli build`):
//   node prototype/research-mode/run-p1p2.mjs
//   node prototype/research-mode/run-p1p2.mjs --window 40000 --out prototype/research-mode/runs/run2
//
// The script only writes under --out (default: prototype/research-mode/runs/<timestamp>).
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cli = join(repoRoot, "apps", "cli", "bin", "ans.cjs");

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const window = arg("--window", "40000");
const out = resolve(repoRoot, arg("--out", join("prototype", "research-mode", "runs", new Date().toISOString().replace(/[:.]/g, "-"))));
const question = arg(
  "--question",
  "请做一次小型深度调研：2025–2026 年 AI coding agent 的长期记忆（long-term memory）方案有哪些主流技术路线？请按三个角度各做至少 2 次搜索：①学术论文/评测，②开源项目实现（如 mem0、Letta、Zep、Graphiti），③商业产品文档（如 OpenAI、Anthropic、Cursor）。每个角度搜完后，列出你准备核验的页面清单（用 m: 句柄），并调用 fetch 读原文。最后写一份对比报告（各方案做法、优缺点、适用场景）并列出读过的来源。严格按 system prompt 里的 research protocol 执行：每轮先写账行，再调工具；至少 6 次搜索、3 个角度、4 篇原文。",
);

if (!existsSync(cli)) {
  console.error("missing " + cli + " — run `pnpm -C apps/cli build` first");
  process.exit(1);
}

mkdirSync(out, { recursive: true });
const domainsDir = join(out, "domains");
mkdirSync(domainsDir, { recursive: true });
copyFileSync(join(here, "fixture", "domains", "research.toml"), join(domainsDir, "research.toml"));
const piDir = join(out, "pi-sessions");
mkdirSync(piDir, { recursive: true });
const dbPath = join(out, "anysearch.db");

const env = {
  ...process.env,
  ANS_DOMAIN: "research",
  ANS_DOMAINS_DIR: domainsDir,
  ANS_LLM_CONTEXT_WINDOW: window,
  ANS_DB_PATH: dbPath,
  ANS_PI_SESSION_DIR: piDir,
};

console.log("[proto] running ans chat -p (window=" + window + ")");
const startedAt = Date.now();
const result = spawnSync(process.execPath, [cli, "chat", "-p", question], {
  cwd: out,
  env,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
  timeout: 15 * 60 * 1000,
});
const elapsedMs = Date.now() - startedAt;
writeFileSync(join(out, "stdout.txt"), result.stdout ?? "", "utf8");
writeFileSync(join(out, "stderr.txt"), result.stderr ?? "", "utf8");
console.log("[proto] exit=" + result.status + " elapsedMs=" + elapsedMs);
if (result.error) console.error("[proto] spawn error: " + result.error.message);

const sessions = existsSync(piDir)
  ? readdirSync(piDir).filter((f) => f.endsWith(".jsonl")).map((f) => join(piDir, f))
  : [];
sessions.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const sessionFile = sessions[0];
if (!sessionFile) {
  console.error("[proto] no PI session record found under " + piDir);
  process.exit(1);
}
console.log("[proto] session=" + sessionFile);

const analysis = spawnSync(process.execPath, [join(here, "analyze-session.mjs"), sessionFile], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (analysis.status !== 0) {
  console.error(analysis.stderr);
  process.exit(1);
}
writeFileSync(join(out, "analysis.json"), analysis.stdout, "utf8");

const timing = spawnSync(process.execPath, [join(here, "analyze-tool-timing.mjs"), sessionFile], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (timing.status === 0) writeFileSync(join(out, "timing.json"), timing.stdout, "utf8");

const meta = {
  question,
  model: process.env.ANS_LLM_MODEL ?? null,
  provider: process.env.ANS_LLM_PROVIDER ?? null,
  baseUrl: process.env.ANS_LLM_BASE_URL ?? null,
  api: process.env.ANS_LLM_API ?? null,
  envContextWindow: window,
  note: "Custom endpoint: LlmSession.contextWindow is undefined without ANS_LLM_CONTEXT_WINDOW; pi-runtime falls back to 128000. With ANS_LLM_CONTEXT_WINDOW set, both LlmSession.contextWindow and PI's model.contextWindow use that value.",
  compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
  fetchLimits: { maxPages: 10, maxUrlsPerCall: 5, maxCharacters: 4000 },
  searchSaturation: { maxCalls: 12, maxNoNewStreak: 2 },
  runTimeoutMs: 300000,
  exitCode: result.status,
  elapsedMs,
};
writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

const parsed = JSON.parse(analysis.stdout);
console.log("[proto] compactions=" + parsed.totals.compactions +
  " searches=" + parsed.totals.searchCalls +
  " distinctQueries=" + parsed.totals.distinctQueries +
  " fetchCalls=" + parsed.totals.fetchCalls +
  " uniquePages=" + parsed.totals.uniquePages);
console.log("[proto] P1 pass=" + parsed.p1.pass +
  " afterCompactionTurns=" + parsed.p1.afterCompactionTurns.length +
  " mismatches=" + parsed.p1.mismatches.length +
  " missingLedgerTurns=" + parsed.p1.missingLedgerTurns.length);
console.log("[proto] P2 hitPageBudget=" + parsed.p2.hitPageBudget +
  " hits=" + parsed.p2.hits.length +
  " pagesRead=" + parsed.p2.totalPagesRead +
  " handlesRequested=" + parsed.p2.totalHandlesRequested);
console.log("[proto] agentDurationMs=" + parsed.timing.agentDurationMs +
  " under300s=" + parsed.timing.under300s);
