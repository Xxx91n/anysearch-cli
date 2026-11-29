// `pnpm -C packages/kernel eval:facts` — the fact-coverage evaluation (#614).
//
// Lives outside `src/` on purpose: `ship-gate` step 1d forbids `process.stdout.*`
// anywhere in `packages/kernel/src`, because that tree ships inside the MCP
// server where stdout is the JSON-RPC stream. This file is the printing shell;
// everything that measures stays in `src/eval/fact-coverage/`.
//
// Reads the endpoint from the same env the product uses (ANS_LLM_*), runs both
// feed methods over the fixed set, prints the comparison, and optionally writes
// the JSON + Markdown record. Needs a real model: there is no offline mode, and
// a run without a reachable endpoint exits 2 instead of reporting zeros.
//
// Exit codes: 0 = both arms ran and the report answers the question;
// 2 = setup (missing endpoint/model/key, no items, a judge endpoint that is not
// OpenAI-compatible chat); 1 = the run did not happen (model unreachable, the
// materials never formed a cluster, or a judge call failed).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  FACT_COVERAGE_ITEMS,
  FACT_COVERAGE_SNIPPET_CHARS,
  type FactCoverageItem,
} from "../src/eval/fact-coverage/fixtures";
import {
  FACT_JUDGE_RUBRIC,
  armLabel,
  formatFactCoverageReport,
  runFactCoverage,
  type FactCoverageReport,
  type FactJudge,
  type FactJudgeResult,
} from "../src/eval/fact-coverage/runner";
import type { LlmEndpointKind } from "../src/llm-init";

interface Args {
  json?: string;
  md?: string;
  items?: string[];
  snippetChars: number;
  judgeModel?: string;
  usdIn?: number;
  usdOut?: number;
  keepDb: boolean;
}

/** A NaN window would make the snippet arm read whole pages and erase the comparison. */
function positiveInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(flag + " 只收正整数，收到 " + JSON.stringify(raw));
  return n;
}

function nonNegative(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(flag + " 只收非负数，收到 " + JSON.stringify(raw));
  return n;
}

/** `--help` stops argument parsing without exiting, so stdout still drains. */
const HELP = "help" as const;

function parseArgs(argv: readonly string[]): Args | typeof HELP {
  const args: Args = { snippetChars: FACT_COVERAGE_SNIPPET_CHARS, keepDb: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(flag + " 后面要跟一个值");
      return v;
    };
    switch (flag) {
      case "--json": args.json = value(); break;
      case "--md": args.md = value(); break;
      case "--items": args.items = value().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--snippet-chars": args.snippetChars = positiveInt(flag, value()); break;
      case "--judge-model": args.judgeModel = value(); break;
      case "--usd-in": args.usdIn = nonNegative(flag, value()); break;
      case "--usd-out": args.usdOut = nonNegative(flag, value()); break;
      case "--keep-db": args.keepDb = true; break;
      case "--help":
      case "-h":
        return HELP;
      default:
        throw new Error("不认识的参数：" + flag);
    }
  }
  return args;
}

function help(): string {
  return [
    "fact-coverage — 整页 vs " + FACT_COVERAGE_SNIPPET_CHARS + " 字片段，同一批材料跑两遍，比覆盖率/漏检/成本",
    "",
    "用法: pnpm -C packages/kernel eval:facts [--json 路径] [--md 路径] [选项]",
    "  整页 vs " + FACT_COVERAGE_SNIPPET_CHARS + " 字片段，两臂各跑一遍整理再逐条判事实。",
    "",
    "环境变量（和产品一致）:",
    "  ANS_LLM_PROVIDER / ANS_LLM_MODEL / ANS_LLM_BASE_URL / ANS_LLM_API / ANS_LLM_API_KEY",
    "  JUDGE_MODEL 可选，判官换个模型；不设就用摘要模型",
    "",
    "选项:",
    "  --json 路径        把完整报告写成 JSON",
    "  --md 路径          把报告写成 Markdown（贴票用）",
    "  --items a,b        只跑指定的条目 id（冒烟用）",
    "  --snippet-chars N  片段窗口大小，默认 " + FACT_COVERAGE_SNIPPET_CHARS,
    "  --judge-model M    判官模型，默认同摘要模型",
    "  --usd-in N         输入每百万 token 的美元价，端点不报价时用来估算成本",
    "  --usd-out N        输出每百万 token 的美元价",
    "  --keep-db          跑完保留临时库，方便查为什么没写出知识",
    "",
    "退出码: 0 正常；2 配置缺失；1 模型没跑起来、材料没成簇，或判官有调用失败。",
    "",
  ].join("\n");
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** One yes/no question per fact, temperature 0, same rubric for both arms. */
function makeJudge(baseUrl: string, model: string, apiKey: string | undefined): FactJudge {
  return async (fact: string, knowledge: string): Promise<FactJudgeResult> => {
    const body = {
      model,
      temperature: 0,
      // A reasoning model spends the first tokens thinking; a tiny cap returns an
      // empty `choices` array with every token spent on reasoning.
      max_tokens: 1024,
      messages: [
        { role: "system", content: FACT_JUDGE_RUBRIC },
        { role: "user", content: "事实：" + fact + "\n\n知识库摘要：\n" + knowledge },
      ],
    };
    try {
      const res = await fetch(trimSlash(baseUrl) + "/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: "Bearer " + apiKey } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        return { score: 0, raw: "http " + res.status, error: "judge http " + res.status };
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const text = String(data.choices?.[0]?.message?.content ?? "").trim();
      // The rubric asks for one character. Anything else is a failed call, not a
      // zero: a chatty reply ("as of 3.7.0 …") would otherwise score 0 and quietly
      // look like the summary missed the fact.
      if (text !== "0" && text !== "1") {
        return { score: 0, raw: text.slice(0, 40), error: "judge reply is not 0/1" };
      }
      return { score: text === "1" ? 1 : 0, raw: text };
    } catch (e) {
      return { score: 0, raw: "", error: "judge failed: " + (e instanceof Error ? e.message : String(e)) };
    }
  };
}

function writeOut(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

async function main(): Promise<number> {
  let args: Args;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed === HELP) {
      process.stdout.write(help());
      return 0;
    }
    args = parsed;
  } catch (e) {
    process.stderr.write("fact-coverage: " + (e instanceof Error ? e.message : String(e)) + "\n");
    return 2;
  }

  const provider = process.env.ANS_LLM_PROVIDER?.trim() ?? "";
  const model = process.env.ANS_LLM_MODEL?.trim() ?? "";
  const baseUrl = process.env.ANS_LLM_BASE_URL?.trim() ?? "";
  const api = (process.env.ANS_LLM_API?.trim() ?? "") as LlmEndpointKind | "";
  const apiKey = process.env.ANS_LLM_API_KEY?.trim();
  const judgeModel = (args.judgeModel?.trim() || process.env.JUDGE_MODEL?.trim()) || model;

  if (!provider || !model || !baseUrl) {
    process.stderr.write(
      "fact-coverage: 需要 ANS_LLM_PROVIDER / ANS_LLM_MODEL / ANS_LLM_BASE_URL（判官也走这个端点）\n",
    );
    return 2;
  }
  if (api !== "chat" && api !== "messages" && api !== "responses") {
    process.stderr.write("fact-coverage: ANS_LLM_BASE_URL 设了就必须给 ANS_LLM_API = chat | messages | responses\n");
    return 2;
  }
  // Design: the judge is a plain OpenAI-compatible chat call, so the endpoint must
  // speak that protocol. 整理 would still work over messages/responses, but every
  // fact would then be judged by a 404 and read as "not covered".
  if (api !== "chat") {
    process.stderr.write(
      "fact-coverage: 判官走 OpenAI 兼容的 /chat/completions，端点必须是 ANS_LLM_API=chat；messages/responses 现在不支持\n",
    );
    return 2;
  }

  const allItems: readonly FactCoverageItem[] = FACT_COVERAGE_ITEMS;
  const items = args.items
    ? allItems.filter((i) => args.items!.includes(i.id))
    : allItems;
  if (items.length === 0) {
    process.stderr.write("fact-coverage: --items 没匹配到任何条目，可选：" + allItems.map((i) => i.id).join(", ") + "\n");
    return 2;
  }

  const report: FactCoverageReport = await runFactCoverage({
    llm: { provider, model, baseUrl, api, ...(apiKey ? { apiKey } : {}) },
    judge: makeJudge(baseUrl, judgeModel, apiKey),
    judgeModel,
    items,
    snippetChars: args.snippetChars,
    ...(args.usdIn !== undefined ? { usdPerMTokIn: args.usdIn } : {}),
    ...(args.usdOut !== undefined ? { usdPerMTokOut: args.usdOut } : {}),
    keepDb: args.keepDb,
    onProgress: (line) => process.stderr.write(line + "\n"),
  });

  // Decide whether the run answers the question BEFORE writing anything: a run that
  // does not must not leave a report on disk that looks like evidence.
  for (const arm of [report.arms.snippet, report.arms.content]) {
    const label = armLabel(arm.arm, report.snippetChars);
    if (arm.judgeErrors > 0) {
      process.stderr.write("fact-coverage: " + label + " 有 " + arm.judgeErrors + " 次判官调用失败，这次跑不出结论" + "\n");
      return 1;
    }
    if (arm.run.llmUnavailable > 0) {
      process.stderr.write("fact-coverage: " + label + " 有 " + arm.run.llmUnavailable + " 个簇没调成模型，这次跑不出结论" + "\n");
      return 1;
    }
    if (arm.run.clustersTriggered < items.length) {
      process.stderr.write(
        "fact-coverage: " + label + " 只触发了 " + arm.run.clustersTriggered + "/" + items.length +
        " 个簇，材料没聚到一起，这次跑不出结论\n",
      );
      return 1;
    }
  }

  const markdown = formatFactCoverageReport(report);
  process.stdout.write(markdown);
  if (args.json) writeOut(args.json, JSON.stringify(report, null, 2) + "\n");
  if (args.md) writeOut(args.md, markdown);
  return 0;
}

// Exit through exitCode so a piped stdout is never cut mid-report: the process
// ends on its own once every handle is closed, and `process.exit()` here would
// truncate the report whenever the reader is slower than the write.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write("fact-coverage: " + (e instanceof Error ? e.stack ?? e.message : String(e)) + "\n");
    process.exitCode = 1;
  },
);
