// Design: status 的“算”只产结构化视图，不碰 stdout；人话由 render.ts 打印。
// 退出码、安装层、接线冲突、上次验证结论都在这里定，渲染层没有第二套判断。

import { existsSync } from "node:fs";
import { resolveConfigHome, resolveLlmConfig } from "@anysearch-cli/store";
import { binOnPath, getHost, hostLocation, hostRegistryProblem, hostRootProblem, listHostIds, type HostDef } from "./hosts.js";
import { PRODUCT_COMMANDS } from "../install-layout.js";
import { computePlan, planHasConflicts } from "./plan.js";
import {
  currentChecksForHost, probeInterruptedForHost, STALE_CHECKS_REASON, type JournalEntry,
} from "./journal.js";
import type { VerifyHostResult } from "./verify/index.js";
import {
  fileToJson, statusJson,
  type HostStatusCapabilityBlock, type HostStatusHostEntry, type HostStatusInstallBlock,
  type HostStatusInterruption, type HostStatusReport, type HostStatusVerificationBlock, type HostStatusWiringHost,
} from "./report.js";
import { repairParts } from "./commands.js";
import { checksAllOk, interruptionFiles, interruptionReason, runVerifyChecks, type VerifyOutcome } from "./recovery.js";
import { renderStatusHuman } from "./render.js";
import type { HostRunOptions, HostStatusResult } from "./run-types.js";

export type HostStatusMode = "offline" | "live";

interface StatusContext {
  projectRoot: string;
  home: string;
  env: NodeJS.ProcessEnv;
  hosts: HostDef[];
  registryProblems: Map<string, string>;
}

/** 先把用法和注册表查完；live 路径在跑探针前也走这里。 */
function statusContext(hostIds: string[], opts: HostRunOptions): StatusContext | null {
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveConfigHome(undefined, env);
  if (!existsSync(projectRoot)) {
    err(`项目目录不存在：${projectRoot}\n`);
    return null;
  }
  const hosts: HostDef[] = [];
  for (const hostId of hostIds) {
    const host = getHost(hostId);
    if (!host) {
      err(`没有这个宿主：${hostId}（可用：${listHostIds().join("、")}）\n`);
      return null;
    }
    hosts.push(host);
  }
  for (const host of hosts) {
    const problem = hostRootProblem(host, env);
    if (problem) {
      err(`${problem}\n`);
      return null;
    }
  }
  const registryProblems = new Map<string, string>();
  for (const host of hosts) {
    const problem = hostRegistryProblem(host, env);
    if (problem) registryProblems.set(host.id, problem);
  }
  return { projectRoot, home, env, hosts, registryProblems };
}

function uncheckedVerification(detail?: string): HostStatusVerificationBlock {
  return {
    state: "unchecked",
    detail: detail ?? "本工具只证明配置写入；宿主真实执行见各专文记录，不冒充跑过",
  };
}

function verificationFromChecks(
  outcome: VerifyOutcome,
  checkedAt: string,
  live: boolean,
): HostStatusVerificationBlock {
  // 空 checks 是「没验过」，不是「通过」；跳过原因和通用话术只在这里定一次。
  if (outcome.checks.length === 0) {
    return uncheckedVerification(outcome.skipped ?? (live ? "本次没有可验证的接线层" : undefined));
  }
  const ok = checksAllOk(outcome.checks);
  return {
    state: ok ? "ok" : "failed",
    detail: live ? (ok ? "本次实测通过" : "本次实测没全过") : (ok ? "上次实测通过" : "上次实测没全过"),
    checkedAt,
    checks: outcome.checks,
    ...(outcome.limitation ? { limitation: outcome.limitation } : {}),
  };
}

function verificationFromEntry(entry: JournalEntry | null): HostStatusVerificationBlock {
  return verificationFromChecks({
    checks: entry?.checks ?? [],
    limitation: entry?.limitation,
    skipped: entry?.skipped,
  }, entry?.ts ?? "", false);
}

function verificationFromLive(
  result: VerifyHostResult | undefined,
  checkedAt: string,
): HostStatusVerificationBlock {
  return verificationFromChecks({
    checks: result?.checks ?? [],
    limitation: result?.limitation,
    skipped: result?.skipped,
  }, checkedAt, true);
}

function verificationFromHistory(
  host: HostDef,
  projectRoot: string,
  home: string,
): HostStatusVerificationBlock {
  const history = currentChecksForHost(host, projectRoot, home);
  if (!history) return verificationFromEntry(null);
  if (history.stale) {
    return uncheckedVerification(STALE_CHECKS_REASON);
  }
  return verificationFromEntry(history.entry);
}

export function aggregateVerification(
  blocks: HostStatusVerificationBlock[],
  live: boolean,
): HostStatusVerificationBlock {
  const checked = blocks.filter((block) => block.checks && block.checks.length > 0);
  if (checked.length === 0) {
    return uncheckedVerification(blocks.length > 0 ? `${blocks.length} 个宿主未验证` : undefined);
  }
  const uncheckedCount = blocks.length - checked.length;
  const failed = checked.some((block) => block.state === "failed");
  const checkedAt = checked.map((block) => block.checkedAt).filter((ts): ts is string => Boolean(ts)).sort().at(-1);
  const limitations = [...new Set(checked.map((block) => block.limitation).filter((text): text is string => Boolean(text)))];
  let state: HostStatusVerificationBlock["state"] = "ok";
  let detail = live ? "本次实测全部通过" : "上次实测全部通过";
  if (failed) {
    state = "failed";
    detail = `有宿主实测没全过${uncheckedCount > 0 ? `；${uncheckedCount} 个宿主未验证` : ""}`;
  } else if (uncheckedCount > 0) {
    state = "unchecked";
    detail = `${uncheckedCount} 个宿主未验证`;
  }
  return {
    state,
    detail,
    ...(checkedAt ? { checkedAt } : {}),
    ...(limitations.length > 0 ? { limitation: limitations.join("；") } : {}),
  };
}

export interface StatusViewHost {
  id: string;
  title: string;
  location: string;
  wiring: HostStatusWiringHost;
  entry: HostStatusHostEntry & { verification: HostStatusVerificationBlock };
  /** 人话原因放这里，不进 --json；wiring.interrupted 才是 JSON 里那份 view。 */
  interruption?: { view: HostStatusInterruption; reason: string };
}

export interface StatusView {
  live: boolean;
  projectRoot: string;
  install: HostStatusInstallBlock;
  hosts: StatusViewHost[];
  capability: HostStatusCapabilityBlock;
  verification: HostStatusVerificationBlock;
  registryProblems: ReadonlyMap<string, string>;
  code: number;
  nextSteps: string[];
  verificationSteps: string[];
  report: HostStatusReport;
}

/**
 * 算 status：安装层、接线层、能力层、宿主验证，最后落成一份视图。
 * 用法错返回 null（错误已经走 opts.stderr），调用方只需退 2。
 */
export function buildStatusView(
  hostIds: string[],
  opts: HostRunOptions,
  mode: HostStatusMode,
  liveResults: ReadonlyMap<string, VerifyHostResult>,
): StatusView | null {
  const context = statusContext(hostIds, opts);
  return context ? buildStatusViewFrom(context, mode, liveResults) : null;
}

function buildStatusViewFrom(
  context: StatusContext,
  mode: HostStatusMode,
  liveResults: ReadonlyMap<string, VerifyHostResult>,
): StatusView {
  const { projectRoot, home, env, hosts, registryProblems } = context;
  const live = mode === "live";
  // 冲突、中断、验证失败都让脚本停下来；安装层缺 bin 仍只是环境信息。
  let attention = registryProblems.size > 0;
  const liveCheckedAt = live ? new Date().toISOString() : "";

  // 安装层：接线命令是不是当前完整安装提供的（只找文件，不执行进程）。
  const commands = PRODUCT_COMMANDS.map((bin) => ({ bin, found: binOnPath(bin, env.PATH) }));
  const install: HostStatusInstallBlock = {
    commands,
    missing: commands.filter((c) => !c.found).map((c) => c.bin),
  };

  // 接线层 + 宿主分组：一次循环把宿主、接线结论、文件条目配成对，渲染时不再
  // 拿 id 回查（查不到就会静默丢一整段输出）。
  const rendered: StatusViewHost[] = [];
  const nextSteps: string[] = [];
  /** 只给人话另起一行的验证失败下一步；中断的提示已经印在接线段里。 */
  const verificationSteps: string[] = [];
  for (const host of hosts) {
    const registryProblem = registryProblems.get(host.id);
    if (registryProblem) {
      const verification = uncheckedVerification("注册表坏了，这次没跑验证");
      rendered.push({
        id: host.id,
        title: host.title,
        location: hostLocation(host, env),
        wiring: { host: host.id, conflict: false, registryProblem },
        entry: { host: host.id, files: [], verification },
      });
      continue;
    }

    const plan = computePlan(host, "connect", { projectRoot, home, env });
    const conflict = planHasConflicts(plan);
    if (conflict) attention = true;
    const interrupted = probeInterruptedForHost(host, projectRoot, home, env);
    let interruption: { view: HostStatusInterruption; reason: string } | undefined;
    if (interrupted) {
      const files = interruptionFiles(interrupted);
      interruption = {
        view: {
          op: interrupted.op,
          ts: interrupted.ts,
          files: files.unwritten,
          ...(files.unverified.length > 0 ? { unverified: files.unverified } : {}),
          ...(files.missing.length > 0 ? { missing: files.missing } : {}),
        },
        reason: interruptionReason(interrupted.op, files),
      };
      attention = true;
      const interruptStep = repairParts(host.id, { projectRoot }).command;
      if (interruptStep) nextSteps.push(interruptStep);
    }
    let verification: HostStatusVerificationBlock;
    if (live) {
      verification = registryProblems.size > 0
        ? uncheckedVerification("这次没跑：同一批里有注册表坏行")
        : verificationFromLive(liveResults.get(host.id), liveCheckedAt);
    } else {
      verification = verificationFromHistory(host, projectRoot, home);
    }
    // Design: 离线 status 也用上次实测结论定退码 — 红绿要能当结论，而且「上次跑过且
    // 失败」不是「没查」；只有 unchecked（从没跑过/结论已失效）才保持 0。
    if (verification.state === "failed") {
      attention = true;
      // 退 1 就得给一条能直接跑的命令，而且要把失败的那层带上参数：repair 默认只验
      // 会话层，拿裸命令重跑会把进程层的红洗成绿。计划本身有冲突 / 中断时 repair
      // 也修不了，提示已经由冲突行或中断提示给出，这里不重复推。
      if (!conflict && !interruption) {
        const processFailed = verification.checks?.some((check) =>
          check.layer === "process" && check.state === "failed") ?? false;
        const parts = repairParts(host.id, { projectRoot, deep: processFailed });
        if (parts.command) nextSteps.push(parts.command);
        verificationSteps.push(parts.hint);
      }
    }
    const entry: HostStatusHostEntry & { verification: HostStatusVerificationBlock } = {
      host: host.id,
      // status 是只读快照：只给 beforeHash，不给 afterHash / backup（没有发生过写入）。
      files: plan.files.map((file) => fileToJson(file, {
        beforeText: file.currentText,
        afterText: null,
        host: host.id,
      })),
      verification,
    };
    rendered.push({
      id: host.id,
      title: host.title,
      location: hostLocation(host, env),
      wiring: interruption
        ? { host: host.id, conflict, interrupted: interruption.view }
        : { host: host.id, conflict },
      entry,
      ...(interruption ? { interruption } : {}),
    });
  }

  // 能力层：模型能力独立标未配置——只看「设了没」，不读值本身；
  // 缺配置不阻断接入，两层各说各的。默认离线不读凭据，--live 才读。
  const envKeys = ["ANS_LLM_API_KEY", "ANYSEARCH_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY"];
  const llm = resolveLlmConfig({
    cwd: projectRoot, home, env, warn: () => {},
    credentials: live && registryProblems.size === 0,
  });
  const capability: HostStatusCapabilityBlock = {
    env: envKeys.map((key) => ({ key, set: Boolean(env[key] && String(env[key]).length > 0) })),
    provider: llm.provider
      ? { configured: true, ...(llm.sources.provider ? { source: llm.sources.provider } : {}) }
      : { configured: false },
    model: llm.model
      ? { configured: true, ...(llm.sources.model ? { source: llm.sources.model } : {}) }
      : { configured: false },
  };

  const verification = aggregateVerification(rendered.map((item) => item.entry.verification), live);
  const registryProblem = [...registryProblems.values()].join("\n");
  const report: HostStatusReport = {
    install,
    wiring: { hosts: rendered.map((item) => item.wiring) },
    capability,
    verification,
    hosts: rendered.map((item) => item.entry),
    ...(registryProblem ? { registryProblem } : {}),
  };

  return {
    live,
    projectRoot,
    install,
    hosts: rendered,
    capability,
    verification,
    registryProblems,
    code: attention ? 1 : 0,
    nextSteps,
    verificationSteps,
    report,
  };
}

/** 视图 → 人话 + 可选的 JSON 信封；这是 status 唯一的输出口。 */
function finishStatus(view: StatusView, opts: HostRunOptions): HostStatusResult {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  // --json：stdout 只留一份文档，人话全走 stderr。
  const human = opts.json ? err : out;
  human(renderStatusHuman(view) + "\n");
  if (opts.json) {
    out(JSON.stringify(statusJson({
      command: opts.command,
      host: view.hosts.length === 1 ? view.hosts[0]?.id ?? null : null,
      projectRoot: view.projectRoot,
      exitCode: view.code,
      files: view.report.hosts.flatMap((entry) => entry.files),
      nextSteps: [...new Set(view.nextSteps)],
      report: view.report,
    }), null, 2) + "\n");
  }
  return { code: view.code, report: view.report };
}

/** 默认离线：配置层现算，验证层只读上次结论。签名保持同步。 */
export function runHostStatus(
  hostIds: string[],
  opts: HostRunOptions = {},
): HostStatusResult {
  const view = buildStatusView(hostIds, opts, "offline", new Map());
  return view ? finishStatus(view, opts) : { code: 2 };
}

/** --live：坏行整批跳过，健康宿主并行现跑会话层和进程层，再走同一个渲染器。 */
export async function runHostStatusLive(
  hostIds: string[],
  opts: HostRunOptions = {},
): Promise<HostStatusResult> {
  const context = statusContext(hostIds, opts);
  if (!context) return { code: 2 };
  const liveResults = new Map<string, VerifyHostResult>();
  if (context.registryProblems.size === 0) {
    // 每个宿主各有自己的临时目录和隔离子进程，不写共享状态；并行避免 4×65s 串行等待。
    const results = await Promise.all(context.hosts.map(async (host) => [
      host.id,
      await runVerifyChecks(host, ["session", "process"], opts.verifyIo),
    ] as const));
    for (const [hostId, result] of results) liveResults.set(hostId, result);
  }
  return finishStatus(buildStatusViewFrom(context, "live", liveResults), opts);
}
