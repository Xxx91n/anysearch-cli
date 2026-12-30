// `ans mcp status`：只读打印当前领域的发现文件、daemon /health、进程/任务登记、升级准入和暂停记录。
// 缺文件就报缺，不新建；只有找到只读令牌才探 /health。
import { existsSync } from "node:fs";
import {
  errorText,
  openTaskRegistryReadonly,
  tryDomainName,
  type TaskRegistry,
} from "@anysearch-cli/store";
import { ansDurableDbPath, ansMcpServerRegistryPath } from "@anysearch-cli/store/paths";
import {
  readMcpServerRegistry,
  type McpServerRegistryEntry,
} from "@anysearch-cli/store/mcp-server-registry";
import { probeLocalHealth, readServerToken, resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { readUpgradePauseRecord, type PauseRecord } from "@anysearch-cli/store/upgrade-pause";

type OwnerState = "alive" | "dead" | "unknown";

export interface StatusProcessRow {
  pid: number;
  entry: string;
  build: string | null;
  startedAt: string;
  ownerState: OwnerState;
}

export interface StatusTaskRow {
  taskId: string;
  kind: string;
  entry: string;
  ownerPid: number;
  ownerHost: string;
  startedAt: string;
  dismissedAt: string | null;
  ownerState: OwnerState;
}

export interface StatusGate {
  gateId: string;
  openedAt: string;
  openedByPid: number;
  openedByHost: string;
  note: string | null;
  ownerState: OwnerState;
}

export type StatusHealth =
  | {
      ok: true;
      version: string;
      buildId: string | null;
      pid: number;
      instanceId: string;
      domain: string;
    }
  | { ok: false; reason: string };

export interface McpStatusReport {
  domain: string | null;
  domainError: string | null;
  discoveryPath: string | null;
  discoveryPresent: boolean;
  discovery: McpServerRegistryEntry | null;
  health: StatusHealth | null;
  dbPath: string;
  dbPresent: boolean;
  dbError: string | null;
  processes: StatusProcessRow[];
  tasks: StatusTaskRow[];
  gate: StatusGate | null;
  pause: PauseRecord | undefined;
}

function probeToken(env: NodeJS.ProcessEnv): string | null {
  // 按 daemon 的优先级只读拿令牌，不新建：ANS_MCP_KEY > ANS_SERVER_TOKEN > 令牌文件。
  const key = env.ANS_MCP_KEY?.trim();
  if (key) return key;
  return readServerToken(env);
}

async function probeHealth(entry: McpServerRegistryEntry, env: NodeJS.ProcessEnv): Promise<StatusHealth> {
  const token = probeToken(env);
  if (!token) return { ok: false, reason: "没有可用的令牌，未探测" };
  const probe = await probeLocalHealth(entry.url, token);
  if (probe.kind === "network") {
    return { ok: false, reason: "连不上：" + probe.message.slice(0, 160) };
  }
  if (probe.kind === "unauthorized") {
    const hint = env.ANS_MCP_KEY?.trim() ? "（客户端用了 ANS_MCP_KEY，确认和 daemon 一致）" : "";
    return { ok: false, reason: "HTTP 401：令牌被拒" + hint };
  }
  if (probe.kind === "http") {
    return { ok: false, reason: "HTTP " + probe.status };
  }
  if (probe.kind === "invalid") {
    return { ok: false, reason: "回包不是合法 JSON" };
  }
  if (probe.kind === "not_ok") {
    return { ok: false, reason: "回包不是 anysearch-mcp 的 /health" };
  }
  const raw = probe.body;
  const serverValue: unknown = "server" in raw ? raw.server : undefined;
  if (serverValue !== "anysearch-mcp") {
    return { ok: false, reason: "回包不是 anysearch-mcp 的 /health" };
  }
  const version = "version" in raw && typeof raw.version === "string" ? raw.version : "";
  const buildId = "buildId" in raw && typeof raw.buildId === "string" ? raw.buildId : null;
  const pidValue: unknown = "pid" in raw ? raw.pid : undefined;
  const instanceId = "instanceId" in raw && typeof raw.instanceId === "string" ? raw.instanceId : "";
  const domain = "domain" in raw && typeof raw.domain === "string" ? raw.domain : "";
  if (!version || !instanceId || !domain || typeof pidValue !== "number") {
    return { ok: false, reason: "回包不是 anysearch-mcp 的 /health" };
  }
  if (instanceId !== entry.instanceId) {
    return { ok: false, reason: "发现记录和 /health 对不上：instanceId 不一致" };
  }
  if (domain !== entry.domain) {
    return { ok: false, reason: "发现记录和 /health 对不上：domain 不一致" };
  }
  if (pidValue !== entry.pid) {
    return { ok: false, reason: "发现记录和 /health 对不上：pid 不一致" };
  }
  return { ok: true, version, buildId, pid: pidValue, instanceId, domain };
}

interface RegistryReadResult {
  processes: StatusProcessRow[];
  tasks: StatusTaskRow[];
  gate: StatusGate | null;
  error: string | null;
}

function readRegistryRows(dbPath: string): RegistryReadResult {
  const empty: RegistryReadResult = { processes: [], tasks: [], gate: null, error: null };
  if (dbPath === ":memory:" || !existsSync(dbPath)) return empty;
  let registry: TaskRegistry;
  try {
    registry = openTaskRegistryReadonly(dbPath);
  } catch (error) {
    return { ...empty, error: errorText(error).slice(0, 200) };
  }
  let error: string | null = null;
  function capture<T>(fn: () => T, fallback: T): T {
    try {
      return fn();
    } catch (cause) {
      error ??= errorText(cause).slice(0, 200);
      return fallback;
    }
  }
  try {
    const processes = capture(
      () => registry.openProcesses()
        .filter((row) => row.entry === "mcp")
        .map((row) => ({
          pid: row.pid,
          entry: row.entry,
          build: row.build,
          startedAt: row.startedAt,
          ownerState: row.ownerState,
        })),
      [],
    );
    const tasks = capture(
      () => registry.openTasks()
        .filter((row) => row.kind.startsWith("mcp."))
        .map((row) => ({
          taskId: row.taskId,
          kind: row.kind,
          entry: row.entry,
          ownerPid: row.ownerPid,
          ownerHost: row.ownerHost,
          startedAt: row.startedAt,
          dismissedAt: row.dismissedAt,
          ownerState: row.ownerState,
        })),
      [],
    );
    const gateState = capture(() => registry.gateOwnerState(), null);
    const gate: StatusGate | null = gateState ? { ...gateState.gate, ownerState: gateState.ownerState } : null;
    return { processes, tasks, gate, error };
  } finally {
    registry.close();
  }
}

export async function collectMcpStatus(env: NodeJS.ProcessEnv = process.env): Promise<McpStatusReport> {
  const active = resolveActiveDomain(env);
  const domain = tryDomainName(active.name);
  const domainError = domain === null ? "领域名不合法（不能是 . 或 ..，也不能带 / 或 \\）" : null;
  const discoveryPath = domain === null ? null : ansMcpServerRegistryPath(env, domain);
  const discoveryPresent = discoveryPath !== null && existsSync(discoveryPath);
  const discovery = domain === null ? null : readMcpServerRegistry(env, domain);
  const dbPath = ansDurableDbPath(env);
  const registry = domain === null
    ? { processes: [], tasks: [], gate: null, error: null }
    : readRegistryRows(dbPath);
  const health = discovery ? await probeHealth(discovery, env) : null;
  return {
    domain,
    domainError,
    discoveryPath,
    discoveryPresent,
    discovery,
    health,
    dbPath,
    dbPresent: dbPath !== ":memory:" && existsSync(dbPath),
    dbError: registry.error,
    processes: registry.processes,
    tasks: registry.tasks,
    gate: registry.gate,
    pause: readUpgradePauseRecord(env),
  };
}

function ownerText(state: OwnerState): string {
  if (state === "alive") return "本机活着";
  if (state === "dead") return "本机已不在";
  return "别的机器，无法确认";
}

export function formatMcpStatus(report: McpStatusReport): string {
  const lines: string[] = [];
  lines.push(report.domainError
    ? "ans mcp status（领域名不合法）"
    : "ans mcp status（领域 " + report.domain + "）");
  if (report.domainError) {
    lines.push("发现文件：没读（" + report.domainError + "）");
  } else {
    lines.push("发现文件：" + report.discoveryPath);
    const entry = report.discovery;
    if (entry) {
      lines.push(
        "  已发布 " + entry.url + "（pid " + entry.pid + "，起于 " + entry.startedAt +
        "，build " + (entry.buildId ?? "没有构建记录") + "，host " + entry.host +
        "，instanceId " + entry.instanceId + "）",
      );
    } else if (report.discoveryPresent) {
      lines.push("  文件在，但没有可用的记录（坏了、别的机器、pid 不在或不是 loopback）");
    } else {
      lines.push("  没有发现记录");
    }
  }
  const entry = report.discovery;
  if (!entry) {
    lines.push(report.domainError ? "/health：领域名不合法，没探" : "/health：没有可用的发现记录，未探测");
  } else {
    const health = report.health;
    if (health && health.ok) {
      lines.push(
        "/health：ok（pid " + health.pid + "，version " + health.version +
        "，buildId " + (health.buildId ?? "null") + "，domain " + health.domain +
        "，instanceId 一致）",
      );
    } else {
      lines.push("/health：" + (health ? health.reason : "没探"));
    }
  }
  if (report.domainError) {
    lines.push("进程登记库：没读（领域名不合法）");
  } else if (report.dbError) {
    lines.push("进程登记库读不了：" + report.dbError);
    lines.push("entry=mcp 进程行：没读（库读不了）");
    lines.push("未收尾的 mcp.* 任务：没读（库读不了）");
    lines.push("升级准入：没读（库读不了）");
  } else {
    if (!report.dbPresent) {
      lines.push("进程登记库：" + report.dbPath + "（还没有；没有进程行和任务行可读）");
    } else {
      lines.push("进程登记库：" + report.dbPath);
    }
    lines.push("entry=mcp 进程行：" + report.processes.length + " 条");
    for (const row of report.processes) {
      lines.push(
        "  pid " + row.pid + "（" + ownerText(row.ownerState) + "），build " +
        (row.build ?? "没有构建记录") + "，起于 " + row.startedAt,
      );
    }
    lines.push("未收尾的 mcp.* 任务：" + report.tasks.length + " 条");
    for (const task of report.tasks) {
      lines.push(
        "  " + task.taskId + " " + task.kind + "（" + task.entry + "，pid " + task.ownerPid +
        "，" + ownerText(task.ownerState) + "，起于 " + task.startedAt +
        (task.dismissedAt ? "，已 dismiss 于 " + task.dismissedAt : "") + "）",
      );
    }
    if (report.gate) {
      lines.push(
        "升级准入：关闭（" + report.gate.gateId + "，开于 " + report.gate.openedAt +
        "，pid " + report.gate.openedByPid + "@" + report.gate.openedByHost +
        "，" + ownerText(report.gate.ownerState) +
        (report.gate.note ? "，备注 " + report.gate.note : "") + "）",
      );
    } else {
      lines.push("升级准入：开");
    }
  }
  if (report.pause) {
    lines.push(
      "暂停记录：有（gate " + report.pause.gateId + "，排空于 " + report.pause.drainedAt +
      "，当时 build " + (report.pause.from.buildId ?? "没有构建记录") + "）",
    );
  } else {
    lines.push("暂停记录：无");
  }
  return lines.map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")).join("\n") + "\n";
}

export async function runMcpStatus(
  opts: { env?: NodeJS.ProcessEnv; stdout?: (text: string) => void } = {},
): Promise<number> {
  const report = await collectMcpStatus(opts.env ?? process.env);
  const write = opts.stdout ?? ((text: string) => { process.stdout.write(text); });
  write(formatMcpStatus(report));
  return 0;
}
