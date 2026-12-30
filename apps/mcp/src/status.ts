// `ans mcp status` — read-only status for the Active Domain's shared daemon.
//
// Design: every fact comes from a read-only source — the discovery file, one
// `/health` probe when a usable record names a live daemon, a readonly SQLite
// connection for `entry=mcp` process rows and open `mcp.*` task rows, and the
// upgrade pause file. It never starts or stops a server, kills a process,
// mints a token, or writes the database: a missing DB or token is reported as
// absent instead of created.
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import type Database from "better-sqlite3";
import { openDatabase } from "@anysearch-cli/store";
import { ansDurableDbPath, ansMcpServerRegistryPath } from "@anysearch-cli/store/paths";
import {
  readMcpServerRegistry,
  type McpServerRegistryEntry,
} from "@anysearch-cli/store/mcp-server-registry";
import { readServerToken, resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { readUpgradePauseRecord, type PauseRecord } from "@anysearch-cli/store/upgrade-pause";
import { pidIsAlive } from "@anysearch-cli/store/process-liveness";

const HEALTH_TIMEOUT_MS = 2000;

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
}

export type StatusHealth =
  | {
      ok: true;
      version: string;
      buildId: string | null;
      commit: string | null;
      builtAt: string | null;
      pid: number | null;
      startedAt: string;
      instanceId: string;
      domain: string;
      instanceMatches: boolean;
    }
  | { ok: false; reason: string };

export interface McpStatusReport {
  domain: string;
  discoveryPath: string;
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function probeOwnerState(ownerHost: string, pid: number): OwnerState {
  if (ownerHost !== hostname()) return "unknown";
  return pidIsAlive(pid) ? "alive" : "dead";
}

function probeToken(env: NodeJS.ProcessEnv): string | null {
  // Same read-only priority as the daemon client: ANS_MCP_KEY, then
  // ANS_SERVER_TOKEN, then the token file. Never mints one.
  const key = env.ANS_MCP_KEY?.trim();
  if (key) return key;
  return readServerToken(env);
}

async function probeHealth(
  entry: McpServerRegistryEntry,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<StatusHealth> {
  const token = probeToken(env);
  let response: Response;
  try {
    response = await fetch(entry.url.replace(/\/+$/, "") + "/health", {
      ...(token ? { headers: { Authorization: "Bearer " + token } } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: "连不上：" + errorText(error).slice(0, 160) };
  }
  if (response.status === 401 || response.status === 403) {
    try { await response.body?.cancel(); } catch { /* already closed */ }
    return {
      ok: false,
      reason: token
        ? "HTTP " + response.status + "：令牌被拒"
        : "HTTP " + response.status + "：本机没有可用的令牌",
    };
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* already closed */ }
    return { ok: false, reason: "HTTP " + response.status };
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    return { ok: false, reason: "回包不是合法 JSON：" + errorText(error).slice(0, 160) };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "回包不是 JSON 对象" };
  }
  const statusValue: unknown = "status" in raw ? raw.status : undefined;
  const serverValue: unknown = "server" in raw ? raw.server : undefined;
  if (statusValue !== "ok" || serverValue !== "anysearch-mcp") {
    return { ok: false, reason: "回包不是 anysearch-mcp 的 /health" };
  }
  const version = "version" in raw && typeof raw.version === "string" ? raw.version : "";
  const buildId = "buildId" in raw && typeof raw.buildId === "string" ? raw.buildId : null;
  const commit = "commit" in raw && typeof raw.commit === "string" ? raw.commit : null;
  const builtAt = "builtAt" in raw && typeof raw.builtAt === "string" ? raw.builtAt : null;
  const pidValue: unknown = "pid" in raw ? raw.pid : undefined;
  const startedAt = "startedAt" in raw && typeof raw.startedAt === "string" ? raw.startedAt : "";
  const instanceId = "instanceId" in raw && typeof raw.instanceId === "string" ? raw.instanceId : "";
  const domain = "domain" in raw && typeof raw.domain === "string" ? raw.domain : entry.domain;
  return {
    ok: true,
    version,
    buildId,
    commit,
    builtAt,
    pid: typeof pidValue === "number" ? pidValue : null,
    startedAt,
    instanceId,
    domain,
    instanceMatches: instanceId === entry.instanceId,
  };
}

interface RegistryReadResult {
  processes: StatusProcessRow[];
  tasks: StatusTaskRow[];
  gate: StatusGate | null;
  error: string | null;
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row !== undefined;
}

function readRegistryRows(dbPath: string): RegistryReadResult {
  const empty: RegistryReadResult = { processes: [], tasks: [], gate: null, error: null };
  if (dbPath === ":memory:" || !existsSync(dbPath)) return empty;
  let db: Database.Database;
  try {
    db = openDatabase(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch (error) {
    return { ...empty, error: errorText(error).slice(0, 200) };
  }
  try {
    const processes: StatusProcessRow[] = [];
    if (tableExists(db, "process_records")) {
      const rows = db.prepare(
        "SELECT pid, owner_host AS ownerHost, entry, build, started_at AS startedAt FROM process_records " +
        "WHERE ended_at IS NULL AND entry = 'mcp' ORDER BY started_at",
      ).all() as unknown[];
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row) || !("pid" in row) || !("entry" in row)) continue;
        const pid = row.pid;
        const entry = row.entry;
        if (typeof pid !== "number" || typeof entry !== "string") continue;
        const ownerHost = "ownerHost" in row && typeof row.ownerHost === "string" ? row.ownerHost : "";
        const build = "build" in row && typeof row.build === "string" ? row.build : null;
        const startedAt = "startedAt" in row && typeof row.startedAt === "string" ? row.startedAt : "";
        processes.push({
          pid,
          entry,
          build,
          startedAt,
          ownerState: probeOwnerState(ownerHost, pid),
        });
      }
    }
    const tasks: StatusTaskRow[] = [];
    if (tableExists(db, "task_records")) {
      const rows = db.prepare(
        "SELECT task_id AS taskId, kind, entry, owner_pid AS ownerPid, owner_host AS ownerHost, " +
        "started_at AS startedAt, dismissed_at AS dismissedAt FROM task_records " +
        "WHERE ended_at IS NULL AND kind LIKE 'mcp.%' ORDER BY started_at",
      ).all() as unknown[];
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row) || !("taskId" in row) || !("kind" in row)) continue;
        const taskId = row.taskId;
        const kind = row.kind;
        const ownerPid = "ownerPid" in row ? row.ownerPid : undefined;
        if (typeof taskId !== "string" || typeof kind !== "string" || typeof ownerPid !== "number") continue;
        const entry = "entry" in row && typeof row.entry === "string" ? row.entry : "";
        const ownerHost = "ownerHost" in row && typeof row.ownerHost === "string" ? row.ownerHost : "";
        const startedAt = "startedAt" in row && typeof row.startedAt === "string" ? row.startedAt : "";
        const dismissedAt = "dismissedAt" in row && typeof row.dismissedAt === "string" ? row.dismissedAt : null;
        tasks.push({
          taskId,
          kind,
          entry,
          ownerPid,
          ownerHost,
          startedAt,
          dismissedAt,
          ownerState: probeOwnerState(ownerHost, ownerPid),
        });
      }
    }
    let gate: StatusGate | null = null;
    if (tableExists(db, "upgrade_gate")) {
      const row = db.prepare(
        "SELECT gate_id AS gateId, opened_at AS openedAt, opened_by_pid AS openedByPid, " +
        "opened_by_host AS openedByHost, note FROM upgrade_gate WHERE id = 1",
      ).get();
      if (row && typeof row === "object" && !Array.isArray(row)) {
        const gateId = "gateId" in row ? row.gateId : undefined;
        const openedAt = "openedAt" in row ? row.openedAt : undefined;
        const openedByPid = "openedByPid" in row ? row.openedByPid : undefined;
        const openedByHost = "openedByHost" in row ? row.openedByHost : undefined;
        if (typeof gateId === "string" && typeof openedAt === "string" &&
          typeof openedByPid === "number" && typeof openedByHost === "string") {
          gate = {
            gateId,
            openedAt,
            openedByPid,
            openedByHost,
            note: "note" in row && typeof row.note === "string" ? row.note : null,
          };
        }
      }
    }
    return { processes, tasks, gate, error: null };
  } catch (error) {
    return { ...empty, error: errorText(error).slice(0, 200) };
  } finally {
    db.close();
  }
}

export interface CollectMcpStatusOptions {
  /** Probe timeout for `/health`; tests may shorten it. */
  healthTimeoutMs?: number;
}

export async function collectMcpStatus(
  env: NodeJS.ProcessEnv = process.env,
  opts: CollectMcpStatusOptions = {},
): Promise<McpStatusReport> {
  const domain = resolveActiveDomain(env).name;
  const discoveryPath = ansMcpServerRegistryPath(env, domain);
  const discoveryPresent = existsSync(discoveryPath);
  const discovery = readMcpServerRegistry(env, domain);
  const dbPath = ansDurableDbPath(env);
  const registry = readRegistryRows(dbPath);
  const health = discovery
    ? await probeHealth(discovery, env, opts.healthTimeoutMs ?? HEALTH_TIMEOUT_MS)
    : null;
  return {
    domain,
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
  return "别的机器，确认不了";
}

export function formatMcpStatus(report: McpStatusReport): string {
  const lines: string[] = [];
  lines.push("ans mcp status（领域 " + report.domain + "）");
  lines.push("发现文件：" + report.discoveryPath);
  const entry = report.discovery;
  if (entry) {
    lines.push(
      "  已发布 " + entry.url + "（pid " + entry.pid + "，起于 " + entry.startedAt +
      "，build " + (entry.buildId ?? "没记是哪一版") + "，host " + entry.host +
      "，instanceId " + entry.instanceId + "）",
    );
  } else if (report.discoveryPresent) {
    lines.push("  文件在，但没有可用的记录（坏了、别的机器、pid 不在或不是 loopback）");
  } else {
    lines.push("  没有发现记录（当前领域没有共享 daemon 在跑）");
  }
  if (!entry) {
    lines.push("/health：没有可用的发现记录，没探");
  } else {
    const health = report.health;
    if (health && health.ok) {
      lines.push(
        "/health：ok（pid " + (health.pid === null ? "未知" : health.pid) + "，version " + health.version +
        "，buildId " + (health.buildId ?? "null") + "，domain " + health.domain +
        "，instanceId " + (health.instanceMatches ? "一致" : "不一致") + "）",
      );
    } else {
      lines.push("/health：" + (health ? health.reason : "没探"));
    }
  }
  if (!report.dbPresent) {
    lines.push("登记库：" + report.dbPath + "（还没有；没有进程行和任务行可读）");
  } else {
    lines.push("登记库：" + report.dbPath);
  }
  if (report.dbError) lines.push("登记库读不了：" + report.dbError);
  lines.push("entry=mcp 进程行：" + report.processes.length + " 条");
  for (const row of report.processes) {
    lines.push(
      "  pid " + row.pid + "（" + ownerText(row.ownerState) + "），build " +
      (row.build ?? "没记是哪一版") + "，起于 " + row.startedAt,
    );
  }
  lines.push("open mcp.* task：" + report.tasks.length + " 条");
  for (const task of report.tasks) {
    lines.push(
      "  " + task.taskId + " " + task.kind + "（" + task.entry + "，pid " + task.ownerPid +
      "，" + ownerText(task.ownerState) + "，起于 " + task.startedAt +
      (task.dismissedAt ? "，已 dismiss 于 " + task.dismissedAt : "") + "）",
    );
  }
  if (report.gate) {
    lines.push(
      "准入 gate：关闭（" + report.gate.gateId + "，开于 " + report.gate.openedAt +
      "，pid " + report.gate.openedByPid + "@" + report.gate.openedByHost +
      (report.gate.note ? "，备注 " + report.gate.note : "") + "）",
    );
  } else {
    lines.push("准入 gate：开");
  }
  if (report.pause) {
    lines.push(
      "暂停记录：有（gate " + report.pause.gateId + "，排空于 " + report.pause.drainedAt +
      "，当时 build " + (report.pause.from.buildId ?? "没打标") + "）",
    );
  } else {
    lines.push("暂停记录：无");
  }
  return lines.join("\n") + "\n";
}

export async function runMcpStatus(
  opts: { env?: NodeJS.ProcessEnv; stdout?: (text: string) => void; healthTimeoutMs?: number } = {},
): Promise<number> {
  const report = await collectMcpStatus(opts.env ?? process.env, {
    ...(opts.healthTimeoutMs === undefined ? {} : { healthTimeoutMs: opts.healthTimeoutMs }),
  });
  const write = opts.stdout ?? ((text: string) => { process.stdout.write(text); });
  write(formatMcpStatus(report));
  return 0;
}
