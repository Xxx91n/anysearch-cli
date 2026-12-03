// ans doctor：分层诊断。四层：安装 / 能力 / 宿主 / 数据。
//
// 每条结果只说四种状态：ready、unconfigured、unchecked、failed。每层分开写，
// 免得一个没配的 key 把整台机器说成坏的，也免得“没查”被当成“没问题”。
// 每条还标 offline 或 live：离线检查只证明本机文件/解析/构造器没问题，不证明
// 联网、模型、宿主真的能用。真实能力要在 live 里单独跑，doctor 不替它打包票。
//
// --live 是唯一联网的开关：只打有 key 的那几家信息源的免费面，没配 key 的源跳过不探；
// 不跑真搜索、不花额度；模型不验。

import { errorText } from "../error-text.js";
import {
  MANUAL_RECOVERY_NOTE,
  type SearchProviderId,
  ansHomeDir,
  ensureUserRootProtected,
  existingUserRoots,
  preMigrationBackupPath,
  preMigrationRecordPath,
  readChunkVectorBacklogFile,
  readPermissionsRecord,
  permissionsRecordUsable,
  permissionsRecordCovers,
  embeddingModelId,
  EMBEDDING_MODEL_UNAVAILABLE,
  readMemoryVectorBacklogFile,
  readMigrationStatus,
  type ChunkVectorBacklog,
  type MigrationLayoutStatus,
  resolveSearchCredentials,
} from "@anysearch-cli/store";
import { resolveDbPath } from "@anysearch-cli/kernel";
import { readUserCredentials, resolveConfigHome } from "../config-llm";
import { DiagReport } from "../diagnostics";
import { installedProduct } from "../build-identity";
import type { DoctorContext } from "./doctor/context";
import { produceCapability } from "./doctor/capability";
import { produceHost } from "./doctor/host";
import { produceInstall } from "./doctor/install";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";

declare const __PACKAGE_VERSION__: string | undefined;
const PKG_VERSION: string =
  typeof __PACKAGE_VERSION__ === "string" && __PACKAGE_VERSION__ ? __PACKAGE_VERSION__ : "0.0.0";

const HELP = `ans doctor [--json] [--strict] [--live] [--fix-permissions]

分层诊断：安装 / 能力 / 宿主 / 数据。每条结果只取四种状态之一：
  可用     查过，是好的
  未配置   还没配，或者本来就不需要配（合法的空，不是坏）
  未检查   没能查，或者没去查（不等于没问题）
  失败     查过，确实坏了

每条还标着是离线检查还是真实调用。默认只读本机，不联网、不启动宿主。
--live 才联网：只打有 key 的那几家信息源的免费面，给每把 key 一个 auth 结论，一次
真搜索都不跑、不花额度。没配 key 的源跳过不探——免费额度这条路能不能用不在这里验。
模型那几家不验（真调一次要花钱，--live 不替它花）。
--fix-permissions 现在就重跑一遍用户根权限：Windows 上是 owner-only 的 ACL，
POSIX 上把根设回 0700 并核对。数据层「数据访问保护」读的就是这一步记下的结果。
--json 输出结构化结果。退出码：有失败是 1；加了 --strict 又有未检查是 5；
其余是 0。`;

export interface DoctorOptions {
  stdout?: (line: string) => void;
  /**
   * 测试缝：把某家的探针指到本地假端点，测 --live 时不碰真上游。生产不传，
   * 探针走各家的公开端点（anysearch 例外：它本来就有 ANYSEARCH_ENDPOINT）。
   */
  endpoints?: Partial<Record<SearchProviderId, string>>;
}

const BACKFILL_COMMAND = "ans memory backfill-vectors";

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

export async function runDoctor(args: string[] = [], opts: DoctorOptions = {}): Promise<number> {
  const write = opts.stdout ?? ((line: string) => process.stdout.write(line + "\n"));
  const json = args.includes("--json");
  const strict = args.includes("--strict");
  // 默认一个字都不联网：CI 的 install-smoke 会跑 ans doctor，默认联网就变成有外部依赖的检查。
  const live = args.includes("--live");
  const fixPermissions = args.includes("--fix-permissions");
  if (args.includes("--help") || args.includes("-h")) {
    write(HELP);
    return 0;
  }
  let fixFailure: string | undefined;
  if (fixPermissions) {
    // 显式修复：忽略缓存的那条记录，现在就重跑一遍用户根权限 pass。
    const result = ensureUserRootProtected(process.env, (message) => process.stderr.write(message), { force: true });
    if (!result.ok && !result.missingRoot) {
      // 根还不存在不是失败：第一次建库/写令牌时才会创建并收紧。
      fixFailure = result.reason ?? "未知原因";
      // 走 stderr：--json 的第一行必须是 JSON。
      process.stderr.write("权限收紧没有成功：" + fixFailure + "\n");
    }
  }

  const report = new DiagReport("ans", PKG_VERSION);
  const cwd = process.cwd();
  // 一份家目录走到底：凭据、配置、宿主接线都从同一个根算，别一半读到临时家目录。
  const configHome = resolveConfigHome();
  const identity = installedProduct();
  // Design: 四层共用的上下文只在命令层建一次；cwd、configHome 和凭据都在这里
  // 算好/读好，每层拿到的是同一个项目根、用户根和同一份凭据。凭据文件只读这一次，
  // 搜索解析器、模型解析器和「user credential file」那一行吃的是同一份结果；
  // --live 的端点注入跟着上下文透传，测试能把它指到本地假端点。
  const credentialFile = readUserCredentials({ home: configHome });
  const credentials = resolveSearchCredentials(process.env, {
    home: configHome,
    credentialsFile: credentialFile,
  });
  const ctx: DoctorContext = {
    identity,
    cwd,
    configHome,
    credentialFile,
    credentials,
    live,
    endpoints: opts.endpoints,
    env: process.env,
  };

  // ── 安装层 ────────────────────────────────────────────────────────────
  for (const entry of produceInstall(ctx)) report.add(entry);

  // ── 能力层 ────────────────────────────────────────────────────────────
  for (const entry of await produceCapability(ctx)) report.add(entry);

  // ── 宿主层 ────────────────────────────────────────────────────────────
  for (const entry of produceHost(ctx)) report.add(entry);

  // ── 数据层 ────────────────────────────────────────────────────────────
  {
    const dbPath = resolveDbPath();
    const dbDir = path.dirname(dbPath);
    if (dbPath === ":memory:") {
      // 内存库没有文件也没有目录：dirname(":memory:") 是 "."，一定存在又可写，
      // 走下面那段探测会说「目录在」，和「库布局」那行的「内存库，不落盘」打架。
      report.add({
        layer: "data",
        name: "durable DB path",
        state: "unconfigured",
        mode: "offline",
        detail: "内存库，不落盘（ANS_DB_PATH=:memory:）",
      });
    } else if (existsSync(dbPath)) {
      report.add({
        layer: "data",
        name: "durable DB path",
        state: "ready",
        mode: "offline",
        detail: `${dbPath}（库文件在）`,
      });
    } else if (existsSync(dbDir)) {
      let writable = true;
      try {
        accessSync(dbDir, constants.W_OK);
      } catch {
        writable = false;
      }
      report.add({
        layer: "data",
        name: "durable DB path",
        state: writable ? "ready" : "failed",
        mode: "offline",
        detail: writable ? `${dbPath}（目录在，还没有库文件）` : `${dbDir} 写不进去，库建不起来`,
      });
    } else {
      report.add({
        layer: "data",
        name: "durable DB path",
        state: "unconfigured",
        mode: "offline",
        detail: `${dbPath}（还没建；第一次用时创建）`,
      });
    }
    const status = readMigrationStatus(dbPath);
    const layoutText: Record<Exclude<MigrationLayoutStatus, "unknown">, string> = {
      memory: "内存库，不落盘",
      absent: "还没有库，第一次用时按当前布局建",
      fresh: "库文件在，还没有表",
      legacy: "旧布局；下次用时先做迁移前备份，再迁移",
      sessionless: "只有观测数据，没有会话表；不需要迁移",
      current: "当前布局",
    };
    if (status.layout === "unknown") {
      report.add({
        layer: "data",
        name: "库布局",
        state: "failed",
        mode: "offline",
        detail: status.error ?? "打不开库，也说不出原因",
      });
    } else {
      report.add({
        layer: "data",
        name: "库布局",
        state: "ready",
        mode: "offline",
        detail: layoutText[status.layout],
      });
      if (status.layout === "current" || status.layout === "legacy") {
        const backup = preMigrationBackupPath(dbPath);
        const record = preMigrationRecordPath(dbPath);
        if (status.backupExists) {
          report.add({
            layer: "data",
            name: "迁移前备份",
            state: "ready",
            mode: "offline",
            detail: `${backup}${status.record ? `（${status.record.createdAt}，${status.record.bytes} 字节，记录 ${record}）` : ""}。${MANUAL_RECOVERY_NOTE}`,
          });
        } else {
          report.add({
            layer: "data",
            name: "迁移前备份",
            state: "unconfigured",
            mode: "offline",
            detail: status.layout === "legacy"
              ? "还没备份，下次用时才会做"
              : "当前布局本来就不需要迁移前备份",
          });
        }
      }
    }
    // 块向量补到哪了。有积压不是坏，关键词那条照常能搜；读真库时只读打开，
    // 不用构造器，免得 doctor 顺手迁移或做备份。两个积压各报各的名字，
    // 同一个模型身份只算一次。
    if (dbPath !== ":memory:" && existsSync(dbPath)) {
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
          report.add({
            layer: "data",
            name: "正文块向量",
            state: "unconfigured",
            mode: "offline",
            detail: "库里还没有可读的块表或正文列（新库还没被会话库补全，或是旧库）；下次 ans 打开时建表，老正文跑 ans memory backfill-vectors 补块",
          });
        } else {
          const chunk = chunkBacklogReport(backlog, model);
          report.add({
            layer: "data",
            name: "正文块向量",
            state: chunk.state,
            mode: "offline",
            detail: chunk.detail,
          });
        }
      } catch (error) {
        report.add({
          layer: "data",
          name: "正文块向量",
          state: "failed",
          mode: "offline",
          detail: errorText(error).slice(0, 160),
        });
      }
      // 记忆向量只读真库统计：上面 vector arm 那行用的是内存库，计数恒为 0。
      // 单独的 try：读失败要报在「记忆向量」名下，不能冒充「正文块向量」坏了。
      try {
        const staleMemories = readMemoryVectorBacklogFile(dbPath, model);
        if (staleMemories !== null && staleMemories > 0) {
          report.add({
            layer: "data",
            name: "记忆向量",
            state: "unconfigured",
            mode: "offline",
            detail: `${staleMemories} 条记忆向量属于旧模型或还没写，跑 ${BACKFILL_COMMAND} 重算`,
          });
        }
      } catch (error) {
        report.add({
          layer: "data",
          name: "记忆向量",
          state: "failed",
          mode: "offline",
          detail: errorText(error).slice(0, 160),
        });
      }
    }
    // 用户根的访问边界：读的是权限 pass 写下的记录，不跑子进程。
    // 非 owner-only 或还没跑过都算“未检查”：默认不挡命令，--strict 才失败。
    const home = ansHomeDir();
    const permissions = readPermissionsRecord(home);
    if (fixFailure !== undefined) {
      report.add({
        layer: "data",
        name: "数据访问保护",
        state: "failed",
        mode: "offline",
        detail: "权限收紧失败：" + fixFailure,
      });
    } else if (!permissions) {
      if (!existsSync(home)) {
        report.add({
          layer: "data",
          name: "数据访问保护",
          state: "unconfigured",
          mode: "offline",
          detail: "还没有用户根（~/.ans）；第一次建库或写令牌时会收紧",
        });
      } else {
        report.add({
          layer: "data",
          name: "数据访问保护",
          state: "unchecked",
          mode: "offline",
          detail: "还没核对过用户根的权限（Windows 上是 ACL，POSIX 上是 0700）；运行 ans doctor --fix-permissions 收紧",
        });
      }
    } else {
      // POSIX 的记录只写当前根；Windows 上还要核对记录确实属于这台机器/这个账户，
      // 并且不能太旧（宽限期后自动重验）。
      const currentRoots = process.platform === "win32" ? existingUserRoots() : [home];
      const covered = permissions.ok && permissionsRecordUsable(permissions) &&
        permissionsRecordCovers(permissions, currentRoots);
      if (covered) {
        report.add({
          layer: "data",
          name: "数据访问保护",
          state: "ready",
          mode: "offline",
          detail: `${permissions.platform} 上已收紧；根：${permissions.roots.join("、")}`,
        });
      } else if (permissions.ok) {
        report.add({
          layer: "data",
          name: "数据访问保护",
          state: "unchecked",
          mode: "offline",
          detail: "权限记录过期、不是当前账户写的，或没覆盖当前所有的根；运行 ans doctor --fix-permissions 重跑",
        });
      } else {
        const ageMs = Date.now() - Date.parse(permissions.at);
        const retrySoon = permissionsRecordUsable(permissions) &&
          Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 24 * 60 * 60 * 1000;
        report.add({
          layer: "data",
          name: "数据访问保护",
          state: "unchecked",
          mode: "offline",
          detail: retrySoon
            ? `上次核对没过（${permissions.reason ?? "不是 owner-only"}）；这条记录 24 小时后会自动重试；想现在重试就跑 ans doctor --fix-permissions`
            : `上次核对没过（${permissions.reason ?? "不是 owner-only"}）；下次跑命令会重跑一遍并重新核对；想现在重试就跑 ans doctor --fix-permissions`,
        });
      }
    }
  }

  const exitCode = report.exitCode(strict);
  if (json) {
    write(JSON.stringify(report.toJson(strict), null, 2));
  } else {
    write(`ans doctor v${PKG_VERSION}`);
    for (const line of report.render(strict)) write(line);
    let conclusion: string;
    if (exitCode === 0) conclusion = "结论：没有失败项。未配置和未检查不是坏，但也不是“已验证”。";
    else if (exitCode === 1) conclusion = "结论：有失败项，先修再继续。";
    else conclusion = "结论：没有失败项，但有未检查项；--strict 下未检查不算通过。";
    write(conclusion);
  }
  return exitCode;
}
