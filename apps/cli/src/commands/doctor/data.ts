// 数据层：库路径、库布局、迁移前备份、正文块与记忆向量的积压、用户根的访问保护、常驻插件服务。
//
// Design: 库路径和迁移状态的解析各包一个 try——抛了只让对应那一行记「未检查」，
// 同层后面几行和另外三层照常出结果。这一层只读：不跑子进程、不迁移、不写文件；
// 权限那一行读的是修复步骤（repair.ts）留下的记录，环境和修复结果都经 ctx 传进来。
// 常驻插件服务那行 --live 才带令牌探 /health。

import { existsSync, accessSync, constants } from "node:fs";
import path from "node:path";
import { errorText } from "../../error-text";
import {
  EMBEDDING_MODEL_UNAVAILABLE,
  FAILURE_RETRY_MS,
  MANUAL_RECOVERY_NOTE,
  ansHomeDir,
  embeddingModelId,
  existingUserRoots,
  permissionsRecordCovers,
  permissionsRecordUsable,
  preMigrationBackupPath,
  preMigrationRecordPath,
  readChunkVectorBacklogFile,
  readMemoryVectorBacklogFile,
  readMigrationStatus,
  readPermissionsRecord,
  type ChunkVectorBacklog,
  type MigrationLayoutStatus,
  type MigrationStatus,
} from "@anysearch-cli/store";
import { resolveDbPath } from "@anysearch-cli/kernel";
import { crashedEntry, type DiagEntry } from "../../diagnostics";
import { BACKFILL_COMMAND } from "../memory";
import { probeLocalHealth, readServerRegistry, readServerToken } from "@anysearch-cli/store/local-service";
import { loopbackUrl } from "@anysearch-cli/store/loopback";
import type { DbPathState, DoctorContext } from "./context";

type DataContext = Pick<DoctorContext, "env" | "repair"> & {
  /** 命令层已经算好的库路径/原因；直接调用这一层的测试可以不传，走下面的 reads 缝。 */
  db?: DbPathState;
  /** 命令层传 --live；直接调用这一层的测试不传时按离线处理。 */
  live?: boolean;
};

/**
 * 读库的两个口子。默认直接调 store / kernel 的读库函数；测试可以传一份会抛的实现进来，
 * 验抛了只丢对应那一行。
 */
export interface DataReads {
  resolveDbPath: (env: NodeJS.ProcessEnv) => string;
  readMigrationStatus: (dbPath: string) => MigrationStatus;
}

const READ_DB: DataReads = { resolveDbPath, readMigrationStatus };

/** 库布局的六种说法（unknown 单独走失败那行）。 */
const LAYOUT_TEXT: Record<Exclude<MigrationLayoutStatus, "unknown">, string> = {
  memory: "内存库，不落盘",
  absent: "还没有库，第一次用时按当前布局建",
  fresh: "库文件在，还没有表",
  legacy: "旧布局；下次用时先做迁移前备份，再迁移",
  sessionless: "只有观测数据，没有会话表；不需要迁移",
  current: "当前布局",
};

/** 正文块向量这一行的状态和说明。积压判定只在这里算一次，state 和 detail 不会走散。 */
function chunkBacklogReport(backlog: ChunkVectorBacklog, chunkModel: string): { state: "ready" | "unconfigured"; detail: string } {
  const facts = [`已补 ${backlog.embedded} 块 / 待补 ${backlog.pending} 块`];
  if (chunkModel === EMBEDDING_MODEL_UNAVAILABLE) {
    facts.push("按任意模型统计（embedding 包用不了：没装或加载失败）");
  }
  if (backlog.pagesWithoutChunks > 0) {
    facts.push(`${backlog.pagesWithoutChunks} 页有正文但节或块缺失，关键词也搜不到`);
  }
  // 只按当前模型的向量数判断截断，别的模型留下的旧行不算。
  if (chunkModel !== EMBEDDING_MODEL_UNAVAILABLE && backlog.embedded > backlog.vectorScanLimit) {
    facts.push(`当前模型的块向量 ${backlog.embedded} 条，检索只扫最近 ${backlog.vectorScanLimit} 条（更老的正文只剩关键词那条）`);
  }
  const needsBlocks = backlog.pagesWithoutChunks > 0;
  const needsVectors = backlog.pending > 0;
  let repair: string;
  if (chunkModel === EMBEDDING_MODEL_UNAVAILABLE) {
    if (needsBlocks || needsVectors) {
      repair = needsBlocks
        ? "跑 " + BACKFILL_COMMAND + " 可重建缺块；块向量要等 embedding 包可用后才能补"
        : "块向量现在补不了（embedding 包用不了）";
    } else {
      repair = "现在没东西要补；包没装只影响块向量这条路，关键词照常";
    }
  } else if (needsBlocks || needsVectors) {
    const actions: string[] = [];
    if (needsBlocks) actions.push("重建缺块");
    if (needsVectors) actions.push("补块向量");
    repair = "跑 " + BACKFILL_COMMAND + " " + actions.join("、");
  } else {
    repair = "没有积压";
  }
  // 缺块、待补块或缺 embedding 包都是待补能力，不是坏掉。
  const state = needsBlocks || needsVectors || chunkModel === EMBEDDING_MODEL_UNAVAILABLE ? "unconfigured" : "ready";
  return { state, detail: facts.join("；") + "。" + repair };
}

/** 库路径那几行：内存库、库文件在、目录在没文件、目录写不进、还没建。 */
function dbPathRows(dbPath: string): DiagEntry[] {
  const dbDir = path.dirname(dbPath);
  if (dbPath === ":memory:") {
    // 内存库没有文件也没有目录：dirname(":memory:") 是 "."，一定存在又可写，
    // 走下面那段探测会说「目录在」，和「库布局」那行的「内存库，不落盘」打架。
    return [{
      layer: "data",
      name: "durable DB path",
      state: "unconfigured",
      mode: "offline",
      detail: "内存库，不落盘（ANS_DB_PATH=:memory:）",
    }];
  }
  if (existsSync(dbPath)) {
    return [{
      layer: "data",
      name: "durable DB path",
      state: "ready",
      mode: "offline",
      detail: `${dbPath}（库文件在）`,
    }];
  }
  if (existsSync(dbDir)) {
    let writable = true;
    try {
      accessSync(dbDir, constants.W_OK);
    } catch {
      writable = false;
    }
    return [{
      layer: "data",
      name: "durable DB path",
      state: writable ? "ready" : "failed",
      mode: "offline",
      detail: writable ? `${dbPath}（目录在，还没有库文件）` : `${dbDir} 写不进去，库建不起来`,
    }];
  }
  return [{
    layer: "data",
    name: "durable DB path",
    state: "unconfigured",
    mode: "offline",
    detail: `${dbPath}（还没建；第一次用时创建）`,
  }];
}

/** 「库布局」。读不出来就抛，由调用方记「未检查」——别让别的行背这口锅。 */
function layoutRow(status: MigrationStatus): DiagEntry {
  if (status.layout === "unknown") {
    return {
      layer: "data",
      name: "库布局",
      state: "failed",
      mode: "offline",
      detail: status.error ?? "打不开库，也说不出原因",
    };
  }
  return {
    layer: "data",
    name: "库布局",
    state: "ready",
    mode: "offline",
    detail: LAYOUT_TEXT[status.layout],
  };
}

/** 「迁移前备份」：只有当前或旧布局才谈得上备份。 */
function backupRow(dbPath: string, status: MigrationStatus): DiagEntry {
  const backup = preMigrationBackupPath(dbPath);
  const record = preMigrationRecordPath(dbPath);
  if (status.backupExists) {
    return {
      layer: "data",
      name: "迁移前备份",
      state: "ready",
      mode: "offline",
      detail: `${backup}${status.record ? `（${status.record.createdAt}，${status.record.bytes} 字节，记录 ${record}）` : ""}。${MANUAL_RECOVERY_NOTE}`,
    };
  }
  return {
    layer: "data",
    name: "迁移前备份",
    state: "unconfigured",
    mode: "offline",
    detail: status.layout === "legacy"
      ? "还没备份，下次用时才会做"
      : "当前布局本来就不需要迁移前备份",
  };
}

/**
 * 两条向量积压。有积压不是坏，关键词那条照常能搜；读真库时只读打开，
 * 不用构造器，免得 doctor 顺手迁移或做备份。
 */
async function vectorRows(dbPath: string): Promise<DiagEntry[]> {
  const entries: DiagEntry[] = [];
  if (dbPath === ":memory:" || !existsSync(dbPath)) return entries;
  // 按当前模型统计；没装包（或身份取不出来）时按任意模型统计，保留真实已补数。
  // 取身份失败不是故障，不能让它把后面的数据层检查全带走。
  let model = EMBEDDING_MODEL_UNAVAILABLE;
  try {
    model = await embeddingModelId();
  } catch { /* fall through as unavailable */ }
  try {
    const backlog = readChunkVectorBacklogFile(
      dbPath,
      model === EMBEDDING_MODEL_UNAVAILABLE ? undefined : model,
    );
    if (!backlog) {
      entries.push({
        layer: "data",
        name: "正文块向量",
        state: "unconfigured",
        mode: "offline",
        detail: "库里还没有可读的块表或正文列（新库还没被会话库补全，或是旧库）；下次 ans 打开时建表，老正文跑 " + BACKFILL_COMMAND + " 补块",
      });
    } else {
      const chunk = chunkBacklogReport(backlog, model);
      entries.push({
        layer: "data",
        name: "正文块向量",
        state: chunk.state,
        mode: "offline",
        detail: chunk.detail,
      });
    }
  } catch (error) {
    entries.push({
      layer: "data",
      name: "正文块向量",
      state: "failed",
      mode: "offline",
      detail: errorText(error).slice(0, 160),
    });
  }
  // 正文块和记忆向量都从这个真库统计，只是两条语句分开读、失败各报各的名字，
  // 读失败要报在「记忆向量」名下，不能冒充「正文块向量」坏了。
  try {
    const staleMemories = readMemoryVectorBacklogFile(dbPath, model);
    if (staleMemories !== null && staleMemories > 0) {
      entries.push({
        layer: "data",
        name: "记忆向量",
        state: "unconfigured",
        mode: "offline",
        detail: `${staleMemories} 条记忆向量属于旧模型或还没写，跑 ${BACKFILL_COMMAND} 重算`,
      });
    }
  } catch (error) {
    entries.push({
      layer: "data",
      name: "记忆向量",
      state: "failed",
      mode: "offline",
      detail: errorText(error).slice(0, 160),
    });
  }
  return entries;
}

/** 用户根的访问边界：读的是权限 pass 写下的记录，不跑子进程。 */
function accessRows(ctx: DataContext): DiagEntry[] {
  const { env, repair } = ctx;
  // 非 owner-only 或还没跑过都算“未检查”：默认不挡命令，--strict 才失败。
  const home = ansHomeDir(env);
  const permissions = readPermissionsRecord(home);
  if (repair.failure !== undefined) {
    return [{
      layer: "data",
      name: "数据访问保护",
      state: "failed",
      mode: "offline",
      detail: "权限收紧失败：" + repair.failure,
    }];
  }
  if (!permissions) {
    if (!existsSync(home)) {
      return [{
        layer: "data",
        name: "数据访问保护",
        state: "unconfigured",
        mode: "offline",
        detail: "还没有用户根（~/.ans）；第一次建库或写令牌时会收紧",
      }];
    }
    return [{
      layer: "data",
      name: "数据访问保护",
      state: "unchecked",
      mode: "offline",
      detail: "还没核对过用户根的权限（Windows 上是 ACL，POSIX 上是 0700）；运行 ans doctor --fix-permissions 收紧",
    }];
  }
  // POSIX 的记录只写当前根；Windows 上还要核对记录确实属于这台机器/这个账户，
  // 并且不能太旧（宽限期后自动重验）。
  const currentRoots = process.platform === "win32" ? existingUserRoots(env) : [home];
  const covered = permissions.ok && permissionsRecordUsable(permissions) &&
    permissionsRecordCovers(permissions, currentRoots);
  if (covered) {
    return [{
      layer: "data",
      name: "数据访问保护",
      state: "ready",
      mode: "offline",
      detail: `${permissions.platform} 上已收紧；根：${permissions.roots.join("、")}`,
    }];
  }
  if (permissions.ok) {
    return [{
      layer: "data",
      name: "数据访问保护",
      state: "unchecked",
      mode: "offline",
      detail: "权限记录过期、不是当前账户写的，或没覆盖当前所有的根；运行 ans doctor --fix-permissions 重跑",
    }];
  }
  const ageMs = Date.now() - Date.parse(permissions.at);
  const retrySoon = permissionsRecordUsable(permissions) &&
    Number.isFinite(ageMs) && ageMs >= 0 && ageMs < FAILURE_RETRY_MS;
  const retryHours = FAILURE_RETRY_MS / (60 * 60 * 1000);
  return [{
    layer: "data",
    name: "数据访问保护",
    state: "unchecked",
    mode: "offline",
    detail: retrySoon
      ? `上次核对没过（${permissions.reason ?? "不是 owner-only"}）；这条记录 ${retryHours} 小时后会自动重试；想现在重试就跑 ans doctor --fix-permissions`
      : `上次核对没过（${permissions.reason ?? "不是 owner-only"}）；下次跑命令会重跑一遍并重新核对；想现在重试就跑 ans doctor --fix-permissions`,
  }];
}

const PLUGIN_HEALTH_TIMEOUT_MS = 2000;

/** 常驻插件服务（ans-plugin-server）：默认只读令牌和已发布地址；--live 才探 /health。 */
async function pluginServiceRow(ctx: DataContext): Promise<DiagEntry> {
  const token = readServerToken(ctx.env);
  if (!token) {
    return {
      layer: "data",
      name: "常驻插件服务",
      state: "unconfigured",
      mode: "offline",
      detail: "没找到安装令牌；需要项目索引回退时手动启动 ans-plugin-server",
    };
  }
  // 地址来源：显式 ANS_SERVER_URL 或注册表；只认 loopback origin，原始串不回显。
  let explicitUrl: string | null = null;
  let explicitInvalid = false;
  const explicitRaw = ctx.env.ANS_SERVER_URL?.trim();
  if (explicitRaw) {
    const normalized = loopbackUrl(explicitRaw);
    if (normalized) explicitUrl = normalized;
    else explicitInvalid = true;
  }
  if (explicitInvalid) {
    return {
      layer: "data",
      name: "常驻插件服务",
      state: "unchecked",
      mode: "offline",
      detail: "ANS_SERVER_URL 不是 loopback 地址；常驻插件服务只探本机已发布地址",
    };
  }
  const publishedUrl = explicitUrl ?? readServerRegistry(ctx.env)?.url ?? null;
  if (!publishedUrl) {
    return {
      layer: "data",
      name: "常驻插件服务",
      state: "unconfigured",
      mode: "offline",
      detail: "有安装令牌，但没有已发布地址（注册表里没有记录）；需要时手动启动 ans-plugin-server",
    };
  }
  if (!ctx.live) {
    const address = explicitUrl !== null ? `ANS_SERVER_URL 指向 ${publishedUrl}` : `已发布地址 ${publishedUrl}`;
    return {
      layer: "data",
      name: "常驻插件服务",
      state: "unchecked",
      mode: "offline",
      detail: `${address}；常驻插件服务要手动启动；加 --live 才带令牌探 /health`,
    };
  }
  const url = publishedUrl;
  const probe = await probeLocalHealth(url, token, PLUGIN_HEALTH_TIMEOUT_MS);
  if (probe.kind !== "ok") {
    let detail: string;
    switch (probe.kind) {
      case "network":
        detail = `连不上 ${url}/health：${probe.message.slice(0, 160)}`;
        break;
      case "unauthorized":
        detail = `插件服务 ${url}/health 返回 HTTP ${probe.status}：令牌被拒（核对 ANS_SERVER_TOKEN 或 ~/.ans/server-token，必要时重启插件服务）`;
        break;
      case "http":
        detail = `插件服务 ${url}/health 返回 HTTP ${probe.status}`;
        break;
      case "invalid":
        detail = `插件服务 ${url}/health 回包不是合法 JSON`;
        break;
      case "not_ok":
        detail = `插件服务 ${url}/health 回包不是 status: ok`;
        break;
    }
    return { layer: "data", name: "常驻插件服务", state: "failed", mode: "live", detail };
  }
  const timestampValue: unknown = "timestamp" in probe.body ? probe.body.timestamp : undefined;
  if (typeof timestampValue !== "number" || !Number.isFinite(timestampValue)) {
    return {
      layer: "data",
      name: "常驻插件服务",
      state: "failed",
      mode: "live",
      detail: `插件服务 ${url}/health 回包缺少 timestamp（不像 ans-plugin-server）`,
    };
  }
  return {
    layer: "data",
    name: "常驻插件服务",
    state: "ready",
    mode: "live",
    detail: `插件服务在 ${url} 响应（/health 200）`,
  };
}

export async function produceData(ctx: DataContext, reads: DataReads = READ_DB): Promise<DiagEntry[]> {
  const entries: DiagEntry[] = [];

  // 命令层算过就复用，别在同一个进程里解析两次库路径；直接测这一层时不传，仍走 reads 缝。
  let dbPath: string | null = null;
  let pathError: string | undefined;
  if (ctx.db === undefined) {
    try {
      dbPath = reads.resolveDbPath(ctx.env);
    } catch (error) {
      pathError = errorText(error);
    }
  } else if ("error" in ctx.db) {
    pathError = ctx.db.error;
  } else {
    dbPath = ctx.db.path;
  }
  if (pathError !== undefined) {
    entries.push(crashedEntry("data", "durable DB path", "库路径没算出来，这一步没查成：" + pathError.slice(0, 160)));
  }

  if (dbPath !== null) {
    entries.push(...dbPathRows(dbPath));
    let status: MigrationStatus | null = null;
    try {
      status = reads.readMigrationStatus(dbPath);
      entries.push(layoutRow(status));
    } catch (error) {
      entries.push(crashedEntry("data", "库布局", "迁移状态没读出来，这一步没查成：" + errorText(error).slice(0, 160)));
    }
    if (status !== null && (status.layout === "current" || status.layout === "legacy")) {
      entries.push(backupRow(dbPath, status));
    }
    entries.push(...(await vectorRows(dbPath)));
  }

  entries.push(...accessRows(ctx));
  try {
    entries.push(await pluginServiceRow(ctx));
  } catch (error) {
    entries.push(crashedEntry("data", "常驻插件服务", "插件服务状态没查出来，这一步没查成：" + errorText(error).slice(0, 160)));
  }
  return entries;
}
