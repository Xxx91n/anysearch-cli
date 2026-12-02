// ans doctor：分层诊断。四层：安装 / 能力 / 宿主 / 数据。
//
// 每条结果只说四种状态：ready、unconfigured、unchecked、failed。每层分开写，
// 免得一个没配的 key 把整台机器说成坏的，也免得“没查”被当成“没问题”。
// 每条还标 offline 或 live：离线检查只证明本机文件/解析/构造器没问题，不证明
// 联网、模型、宿主真的能用。真实能力要在 live 里单独跑，doctor 不替它打包票。
//
// --live 是唯一联网的开关：只打有 key 的那几家信息源的免费面，没配 key 的源跳过不探；
// 不跑真搜索、不花额度；模型不验。

import { TavilyProvider, AnySearchProvider, createExaProvider, isProbeProviderId, probeProviderAuth } from "@anysearch-cli/retriever/providers";
import type { SearchProvider } from "@anysearch-cli/retriever";
import type { ProbeOutcome } from "@anysearch-cli/retriever/providers";
import {
  MANUAL_RECOVERY_NOTE,
  SEARCH_PROVIDER_IDS,
  type SearchProviderId,
  SqliteSessionStore,
  ansHomeDir,
  domainTomlPath,
  ensureUserRootProtected,
  existingUserRoots,
  listDomainTomls,
  loadDomainByNameIn,
  loadDomainFromString,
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
import { classifyProviderBuildError, resolveDbPath, resolveDomainConstraint } from "@anysearch-cli/kernel";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { domainSearchDirs } from "../db";
import {
  BASE_URL_SOURCE,
  bindingCommand,
  bindingRetarget,
  displayEndpoint,
  LLM_API_VALUES,
  llmKeyLabel,
  normalizeBindingEndpoint,
  providerLabel,
  PROJECT_LLM_KEYS,
  readUserCredentials,
  REQUIRED_LLM_KEYS,
  resolveConfigHome,
  resolveLlmConfig,
  userCredentialsPath,
  type LlmConfigFileState,
  type LlmConfigFileStatus,
  type LlmFileDiagnostic,
  type LlmFileDiagnosticKind,
  type LlmFileFault,
  type LlmLayer,
  type LlmValueDiagnostic,
  type LlmValueDiagnosticKind,
  type ResolvedLlmConfig,
} from "../config-llm";
import { DiagReport, type DiagEntry, type DiagState } from "../diagnostics";
import { describeIdentity, installedProduct } from "../build-identity";
import { binOnPath, getHost, listHostIds } from "../host-wiring/hosts";
import { PRODUCT_COMMANDS } from "../install-layout";
import { computePlan } from "../host-wiring/plan";
import { findInterrupted, wiringRoot } from "../host-wiring/journal";
import { readSwitchHistory } from "../upgrade-record";
import { MANAGED_SKILLS_REL_PATH, managedSkillsRoot, readInstalledSkillsReadOnly } from "../skill-store";
import { probeDetail, probeState } from "../probe-report";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { BROKEN_FILE_LABEL, describeCredentialSource, describeUnconfiguredSource } from "./search-abstain";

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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── LLM 配置的固定两行 + 值级说明 ────────────────────────────────────
//
// 文件状态和值级诊断都来自解析器的结构化事实，这里只翻成 doctor 的四态和一句中文。

/** 六种文件状态 → doctor 四态。只有读不出/TOML 坏算失败。 */
const LLM_FILE_STATE: Record<LlmConfigFileStatus, DiagState> = {
  missing: "unconfigured",
  empty: "unconfigured",
  "no-llm": "unconfigured",
  half: "unconfigured",
  ok: "ready",
  broken: "failed",
};

const LLM_LAYER_TEXT: Record<LlmLayer, string> = {
  cli: "命令行",
  env: "环境变量",
  project: "项目级配置文件",
  user: "用户级配置文件",
  credentials: "凭据文件",
};

/** 模型密钥的来源；`user` 层是从 env_key 指的环境变量读的，不是文件本身。 */
const LLM_KEY_SOURCE_TEXT: Record<LlmLayer, string> = {
  ...LLM_LAYER_TEXT,
  user: "用户级配置里 env_key 指的环境变量",
};

/** 没有说明的 kind 留空，不挂在「忽略键」后面。 */
const LLM_FILE_KIND_NOTE: Record<LlmFileDiagnosticKind, string | undefined> = {
  unreadable: undefined,
  "invalid-toml": undefined,
  "llm-not-table": undefined,
  "not-allowed-key": "项目级只认 " + PROJECT_LLM_KEYS.join("、"),
  "secret-looking-key": "配置文件不存密钥",
  "unknown-key": "不认识的键",
  "invalid-type": "值必须是非空字符串",
};

function llmFileFaultDetail(file: LlmConfigFileState): string {
  const fault: LlmFileFault | undefined = file.fault;
  const displayPath = file.displayPath;
  const kind = file.diagnostics.find((d) => d.kind === "unreadable" || d.kind === "invalid-toml")?.kind;
  if (kind === "unreadable") {
    const reason = fault?.code ? "（" + fault.code + "）" : "（原因未知）";
    return "读不出来：" + displayPath + reason;
  }
  let position: string;
  if (fault?.line !== undefined && fault.column !== undefined) {
    position = "（第 " + fault.line + " 行第 " + fault.column + " 列）";
  } else {
    position = "（原因未知）";
  }
  return "TOML 坏了：" + displayPath + position;
}

/** 一份文件一行的主句。 */
const LLM_FILE_MAIN_DETAIL: Record<
  LlmConfigFileStatus,
  (file: LlmConfigFileState) => string
> = {
  missing: (file) => "没有这个文件：" + file.displayPath,
  empty: (file) => "文件在，里面是空的：" + file.displayPath,
  "no-llm": (file) => {
    const notTable = file.diagnostics.some((d) => d.kind === "llm-not-table");
    return "文件在，但没有 [llm]：" + file.displayPath + (notTable ? "（[llm] 不是表，整段被忽略）" : "");
  },
  half: (file) => {
    const missing = REQUIRED_LLM_KEYS.filter((name) => !file.present.includes(name));
    return file.present.length === 0
      ? "有 [llm]，但 " + REQUIRED_LLM_KEYS.join("、") + " 都没写：" + file.displayPath
      : "有 [llm]，设了 " + file.present.join("、") + "，缺 " + missing.join("、") + "：" + file.displayPath;
  },
  ok: (file) => REQUIRED_LLM_KEYS.join("、") + " 都在：" + file.displayPath,
  broken: (file) => llmFileFaultDetail(file),
};

/** 一份文件一行：状态和路径说清，被丢的键接在后面。 */
function llmFileDetail(file: LlmConfigFileState): string {
  let detail = LLM_FILE_MAIN_DETAIL[file.status](file);
  const ignored = file.diagnostics
    .filter((d): d is LlmFileDiagnostic & { key: string } => d.key !== undefined)
    .map((d) => {
      const note = LLM_FILE_KIND_NOTE[d.kind];
      return note === undefined ? undefined : "忽略 [llm]." + d.key + "：" + note;
    })
    .filter((note): note is string => note !== undefined);
  if (ignored.length > 0) detail += "；" + ignored.join("；");
  return detail;
}

const LLM_API_LIST = LLM_API_VALUES.join(" / ");
const LLM_ENDPOINT_PLACEHOLDER = "'<地址>'";
const LLM_ENDPOINT_MISSING_API = "自定义地址没写 api（要 " + LLM_API_LIST + "）";
const LLM_ENDPOINT_FAILURE = LLM_ENDPOINT_MISSING_API + "，模型起不来";
const LLM_ENDPOINT_INVALID = "自定义地址的 api 值非法，模型起不来";

/** 存着的模型 key 绑错 endpoint 的说明；两个地址都给，但只用安全显示版。 */
function storedKeyEndpointText(provider: string, cfg: ResolvedLlmConfig): string {
  const stored = cfg.storedModelKeyEndpoints ?? [];
  const storedText = stored.length > 0 ? stored.join("、") : "provider 默认地址";
  const effective = normalizeBindingEndpoint(cfg.baseUrl);
  const effectiveText = effective === null ? "provider 默认地址" : displayEndpoint(effective);
  const target = bindingRetarget(
    provider,
    effective,
    cfg.baseUrl !== undefined && cfg.sources.baseUrl !== undefined
      ? { value: cfg.baseUrl, layer: cfg.sources.baseUrl }
      : {},
  );
  const command = bindingCommand(target, LLM_ENDPOINT_PLACEHOLDER);
  let fix: string;
  switch (target.kind) {
    case "default":
      fix = "用 `" + command + "` 重新存，绑到当前 provider 默认地址";
      break;
    case "endpoint":
      fix = "用 `" + command + "` 按当前地址重新存一遍";
      break;
    case "unprintable": {
      const source = target.source === "user"
        ? "用户级配置文件里的 [llm].base_url"
        : BASE_URL_SOURCE[target.source];
      fix = "完整地址在 " + source + "；把 `" + command + "` 里的 " + LLM_ENDPOINT_PLACEHOLDER + " 换成完整地址再跑";
      break;
    }
  }
  return "存着的 " + providerLabel(provider) + " key 绑在 " + storedText +
    "，当前生效的是 " + effectiveText + "；这把 key 没生效。" + fix;
}

/** 值级诊断里的 env_key 名字；credentials 那条没有这个字段。 */
function envKeyLabelText(diag: LlmValueDiagnostic): string {
  return "envKeyLabel" in diag ? diag.envKeyLabel : "那个变量";
}
const LLM_VALUE_DIAGNOSTIC: Record<
  Exclude<LlmValueDiagnosticKind, "api-invalid">,
  {
    row: "model" | "key";
    text: (diag: LlmValueDiagnostic, cfg: ResolvedLlmConfig) => string;
  }
> = {
  "base-url-without-api": {
    row: "model",
    text: (diag) => LLM_ENDPOINT_MISSING_API + "，配好模型前用不了（base_url 来自" + LLM_LAYER_TEXT[diag.layer] + "）",
  },
  "env-key-provider-mismatch": {
    row: "key",
    text: (diag) =>
      "[llm].env_key 指的 " + envKeyLabelText(diag) + " 绑的是别的 provider，当前 provider 不同，这把 key 没用",
  },
  "env-key-unset": {
    row: "key",
    text: (diag) => "[llm].env_key 指的 " + envKeyLabelText(diag) + " 没导出",
  },
  "key-endpoint-mismatch": {
    row: "key",
    text: (diag, cfg) => {
      if (diag.kind === "key-endpoint-mismatch" && diag.layer === "credentials") {
        return storedKeyEndpointText(diag.provider, cfg);
      }
      return "[llm].env_key 指的 " + envKeyLabelText(diag) + " 绑的 endpoint 和当前生效的不一样，这把 key 没用";
    },
  },
};

/**
 * 跑一条探针，并保证它不把异常带出去：探针自己承诺不抛，这里再兜一层，一条探针出
 * 意外不能把整轮报告带走。没登记的 provider 返回 null（还没接探针）。
 */
async function probeQuietly(
  provider: SearchProviderId,
  apiKey: string,
  endpoint: string | undefined,
): Promise<ProbeOutcome | null> {
  if (!isProbeProviderId(provider)) return null;
  try {
    return await probeProviderAuth(provider, { apiKey, endpoint });
  } catch {
    return { auth: "unverified", undetectable: [], problem: { class: "unknown" } };
  }
}

function readNodeFloor(packageRoot: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      engines?: { node?: unknown };
    };
    const floor = parsed.engines?.node;
    return typeof floor === "string" ? floor : null;
  } catch {
    return null;
  }
}

function parseVersion(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 只认 `>=X.Y.Z` 这种写法；认不出来就返回 null，不猜。 */
function meetsFloor(running: string, floor: string): boolean | null {
  const match = /^>=\s*(\d+)\.(\d+)\.(\d+)/.exec(floor);
  if (!match) return null;
  const actual = parseVersion(running);
  if (!actual) return null;
  const wanted: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] > wanted[index]) return true;
    if (actual[index] < wanted[index]) return false;
  }
  return true;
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

  // ── 安装层 ────────────────────────────────────────────────────────────
  report.add({
    layer: "install",
    name: "版本",
    // 没打标就是没法核对版本号，报"未检查"比报"可用"诚实。
    state: identity.buildId ? "ready" : "unchecked",
    mode: "offline",
    detail: describeIdentity(identity),
  });
  report.add({
    layer: "install",
    name: "安装位置",
    state: "ready",
    mode: "offline",
    detail: identity.packageRoot,
  });
  {
    const floor = readNodeFloor(identity.packageRoot);
    const running = process.versions.node;
    const meets = floor ? meetsFloor(running, floor) : null;
    if (meets === null) {
      report.add({
        layer: "install",
        name: "运行时 Node",
        state: "unchecked",
        mode: "offline",
        detail: floor
          ? `当前 ${running}，包里的 engines.node 写法认不出来：${floor}`
          : `当前 ${running}，包里没有 engines.node，核对不了下限`,
      });
    } else if (meets) {
      report.add({
        layer: "install",
        name: "运行时 Node",
        state: "ready",
        mode: "offline",
        detail: `${running}，满足 ${floor}`,
      });
    } else {
      report.add({
        layer: "install",
        name: "运行时 Node",
        state: "failed",
        mode: "offline",
        detail: `${running}，低于包要求的 ${floor}`,
      });
    }
  }
  {
    const missing = PRODUCT_COMMANDS.filter((bin) => !binOnPath(bin));
    if (missing.length === 0) {
      report.add({
        layer: "install",
        name: "完整产品的 bin",
        state: "ready",
        mode: "offline",
        detail: `${PRODUCT_COMMANDS.length} 个都在 PATH 上`,
      });
    } else {
      report.add({
        layer: "install",
        name: "完整产品的 bin",
        state: "unconfigured",
        mode: "offline",
        detail: `PATH 上缺 ${missing.join(", ")}；从检出直接跑时正常，装好以后应该都在`,
      });
    }
  }

  // ── 能力层 ────────────────────────────────────────────────────────────
  // Design: 一次诊断只读一次凭据文件，读坏了只报一条 — 搜索解析器、模型解析器和
  // 这一行吃的是同一份结果，不用再判断「这条是不是上面说过的那条」。
  const credentialFile = readUserCredentials({ home: configHome });
  const credentials = resolveSearchCredentials(process.env, {
    home: configHome,
    credentialsFile: credentialFile,
  });
  {
    // 凭据要显式传进去：key 存在 ~/.ans/credentials.json 里是产品推荐的做法，
    // 只回落到环境变量的构造器会把这类机器误判成失败。规则和运行时一致。
    // exa 交给它自己的工厂建；下面那个 catch 只按「配没配 key」给构造失败分个类。
    const make: Record<SearchProviderId, () => SearchProvider> = {
      tavily: () => new TavilyProvider(credentials.tavily?.apiKey),
      exa: () => createExaProvider(credentials.exa?.apiKey),
      anysearch: () => new AnySearchProvider(credentials.anysearch?.apiKey, credentials.anysearch?.endpoint),
    };
    for (const id of SEARCH_PROVIDER_IDS) {
      try {
        const instance = make[id]();
        // 这一行只证明构造器能建；联网和 key 是否有效不在这里验。
        report.add({
          layer: "capability",
          name: `provider ${id}`,
          state: "ready",
          mode: "offline",
          detail: `id=${instance.id} modes=${instance.modes.join(",")}（只验构造器能建，key 另见「信息源」）`,
        });
      } catch (error) {
        // 三家不带 key 现在都建得起来（exa 走免费额度臂），所以走到这里就是真坏了，
        // 没配 key 也一样——不再有「没 key 就拒」那种合法的空。
        //
        // 原始报错一个字都不打：构造器手里就有 key，运行时报错可能把它带出来
        // （Node 的 "Headers.append: <value> is an invalid header value"）。
        const detail = Boolean(credentials[id]) && classifyProviderBuildError(error) === "credential"
          ? "配了 key，但构造器没建起来：key 可能格式不对或服务端不认。原始报错不打印，免得把 key 带出来"
          : "构造器出了意外的错。原始报错不打印，免得把 key 带出来";
        report.add({
          layer: "capability",
          name: `provider ${id}`,
          state: "failed",
          mode: "offline",
          detail,
        });
      }
    }
  }
  {
    // 构造器自己会建表、跑列迁移、加载原生模块，任何一步都可能抛。放在 try
    // 外面就是整轮 doctor 崩掉、前面查过的一行都出不来。
    let store: SqliteSessionStore | undefined;
    try {
      store = new SqliteSessionStore(":memory:");
      const session = await store.createSession("doctor");
      await store.append(session.id, { role: "user", content: "doctor smoke test" });
      const hits = await store.searchFts5(session.id, "doctor");
      report.add({
        layer: "capability",
        name: "内存会话库",
        state: hits.length >= 1 ? "ready" : "failed",
        mode: "offline",
        detail: `建会话、写一条、FTS 搜到 ${hits.length} 条`,
      });
      // 单独一段：向量臂坏了要报在它自己名下，别让「内存会话库」出现两条一好
      // 一坏、看的人还要猜哪条算数。
      try {
        const telemetry = await store.vectorTelemetry();
        if (telemetry.absent) {
          report.add({
            layer: "capability",
            name: "vector arm",
            state: "unconfigured",
            mode: "offline",
            detail: "@anysearch-cli/embedding absent — FTS-only; enable: npm i -g @anysearch-cli/embedding (pnpm add -g @anysearch-cli/embedding) && ans memory backfill-vectors",
          });
        } else {
          report.add({
            layer: "capability",
            name: "vector arm",
            state: "ready",
            mode: "offline",
            detail: `present embeds=${telemetry.embeds} failures=${telemetry.failures}${telemetry.circuitOpen ? " circuitOpen" : ""}`,
          });
        }
      } catch (error) {
        report.add({
          layer: "capability",
          name: "vector arm",
          state: "failed",
          mode: "offline",
          detail: errorText(error).slice(0, 160),
        });
      }
    } catch (error) {
      report.add({
        layer: "capability",
        name: "内存会话库",
        state: "failed",
        mode: "offline",
        detail: errorText(error).slice(0, 160),
      });
    } finally {
      store?.close();
    }
  }
  {
    const testToml = [
      'name = "doctor"',
      'description = "Doctor smoke test domain"',
      "",
      "[settings]",
      'language = "TypeScript"',
      "",
      "[skills]",
      'active = ["doctor"]',
      "",
      "[sources]",
      'enabled = ["tavily"]',
      "",
      "[rag]",
      'adapter = "none"',
      "",
      "[hooks]",
      'toolWhitelist = ["ctx_execute"]',
    ].join("\n");
    try {
      const schema = loadDomainFromString(testToml);
      report.add({
        layer: "capability",
        name: "领域 TOML 解析",
        state: schema.name === "doctor" && schema.rag.adapter === "none" ? "ready" : "failed",
        mode: "offline",
        detail: `name=${schema.name} rag=${schema.rag.adapter} skills=${schema.skills.active.join(",")}`,
      });
    } catch (error) {
      report.add({
        layer: "capability",
        name: "领域 TOML 解析",
        state: "failed",
        mode: "offline",
        detail: errorText(error).slice(0, 160),
      });
    }
  }
  {
    const credentialsPath = userCredentialsPath(configHome);
    if (credentialFile.error) {
      report.add({
        layer: "capability",
        name: "user credential file",
        state: "failed",
        mode: "offline",
        detail: credentialFile.error,
      });
    } else {
      report.add({
        layer: "capability",
        name: "user credential file",
        state: "ready",
        mode: "offline",
        detail: existsSync(credentialsPath)
          ? `${credentialsPath} (${credentialFile.bindings.length} key(s), plain text)`
          : `${credentialsPath} (not created yet)`,
      });
    }
    // 三家互不依赖：一起打，最坏只等一条超时的时间；报告顺序仍按 SEARCH_PROVIDER_IDS。
    const probes = new Map<SearchProviderId, ProbeOutcome | null>();
    if (live) {
      await Promise.all(
        SEARCH_PROVIDER_IDS.map(async (provider) => {
          const entry = credentials[provider];
          // Design: 没配 key 的源不探免费面 —— ok / rejected 在说这把 key 有没有用，unverified 在
          // 说压根没验成。没 key 时探针只有两种结果：报一个错的（通过、被拒、额度用尽、入口对
          // 不上），或者报一句「没验成」。要验这条路，真跑一次 ans search。
          if (!entry?.apiKey) return;
          const endpoint = opts.endpoints?.[provider]
            ?? (provider === "anysearch" ? credentials.anysearch?.endpoint : undefined);
          probes.set(provider, await probeQuietly(provider, entry.apiKey, endpoint));
        }),
      );
    }
    for (const provider of SEARCH_PROVIDER_IDS) {
      const entry = credentials[provider];
      if (!entry) {
        // 没配 key 不等于这个源没参与：三家都能不带 key 发请求（tavily / anysearch
        // 的免费额度、exa 的免费额度臂）。仍报 unconfigured——免费额度不是稳定可用。
        report.add({
          layer: "capability",
          name: `信息源 ${provider}`,
          state: "unconfigured",
          mode: "offline",
          detail: describeUnconfiguredSource(provider, Boolean(credentials.credentialFileFault)),
        });
        continue;
      }
      // 只有 endpoint、没有 key 也算没配：install-smoke 把 arm 指到死端口时就是这种现场。
      // 这里不套「用免费额度跑」——endpoint 已经不是厂商默认地址，那台有没有免费额度不归我们说了算。
      // 文件坏了的时候 key 可能有，只是读不出来，不能说成「没配」。
      if (!entry.apiKey) {
        report.add({
          layer: "capability",
          name: `信息源 ${provider}`,
          state: "unconfigured",
          mode: "offline",
          detail: credentials.credentialFileFault
            ? "endpoint 设了；" + BROKEN_FILE_LABEL + "，这条臂的 key 读不出来"
            : "endpoint 设了；没配 key",
        });
        continue;
      }
      // 有 key 只说明「key 在这」；好不好要联网才知道，所以默认那句写明「auth 没验」。
      const source = describeCredentialSource(entry.source, provider);
      if (!live) {
        report.add({
          layer: "capability",
          name: `信息源 ${provider}`,
          state: "ready",
          mode: "offline",
          detail: `${source}（auth 没验；--live 才打免费面）`,
        });
        continue;
      }
      const outcome = probes.get(provider);
      if (!outcome) {
        report.add({
          layer: "capability",
          name: `信息源 ${provider}`,
          state: "unchecked",
          mode: "live",
          detail: `${source}；这家还没有免费面探针，没验`,
        });
        continue;
      }
      report.add({
        layer: "capability",
        name: `信息源 ${provider}`,
        state: probeState(outcome),
        mode: "live",
        detail: `${source}；${probeDetail(outcome)}`,
        ...(outcome.undetectable.length > 0 ? { undetectable: [...outcome.undetectable] } : {}),
      });
    }
  }
  {
    // 模型解析器拿同一份已解析结果：它不再读盘，也不再就这份文件报第二条。
    // 原始 warning 不再进 doctor：每一类都由下面的行和 fact 说明，避免英文句子漏出来。
    const llm = resolveLlmConfig({
      cwd,
      home: configHome,
      env: process.env,
      credentialsFile: credentialFile,
      warn: () => {},
    });
    const configured = Boolean(llm.provider && llm.model);
    // 只有最终没有生效的 api 才值得说；某层写了非法值、下层又给了合法值时，
    // 配置本身是可用的，不能提示成「当前值坏了」。
    const invalidApiLayers = llm.api === undefined
      ? llm.valueDiagnostics.filter((d) => d.kind === "api-invalid").map((d) => LLM_LAYER_TEXT[d.layer])
      : [];
    // 只有 provider/model 都在、base_url 也在、却没有合法 api 时，模型配置才失败。
    const endpointBlocked = configured && Boolean(llm.baseUrl && !llm.api);
    // 用户写了 api 只是值非法时，不能说「没写 api」。
    const endpointFailure = invalidApiLayers.length > 0 ? LLM_ENDPOINT_INVALID : LLM_ENDPOINT_FAILURE;
    // 只有 provider/model/apiKey 都直接来自环境变量，才说「值来自环境变量」；
    // 用户级配置或 env_key 指来的值不算，避免让人去环境里找一个不存在的变量。
    const envUsable = configured && !endpointBlocked && Boolean(llm.apiKey) &&
      [llm.sources.provider, llm.sources.model, llm.sources.apiKey].every((source) => source === "env");
    let envNoteAdded = false;
    const fileRows: DiagEntry[] = [
      { name: "配置文件（用户级）", file: llm.configFiles.user },
      { name: "配置文件（项目级）", file: llm.configFiles.project },
    ].map(({ name, file }) => {
      const envNote = file.status === "broken" && envUsable && !envNoteAdded;
      if (envNote) envNoteAdded = true;
      return {
        layer: "capability",
        name,
        state: LLM_FILE_STATE[file.status],
        mode: "offline",
        detail: llmFileDetail(file) + (envNote ? "；值来自环境变量，能用；env 没了就会坏" : ""),
      };
    });
    for (const entry of fileRows) report.add(entry);

    const modelNotes: Array<{ kind: LlmValueDiagnosticKind; text: string }> = [];
    const keyNotes: string[] = [];
    if (invalidApiLayers.length > 0) {
      modelNotes.push({
        kind: "api-invalid",
        text: "api 值非法（来源：" + invalidApiLayers.join("、") + "），只认 " + LLM_API_VALUES.join("、"),
      });
    }
    for (const diag of llm.valueDiagnostics) {
      if (diag.kind === "api-invalid") continue;
      const entry = LLM_VALUE_DIAGNOSTIC[diag.kind];
      const text = entry.text(diag, llm);
      if (entry.row === "model") modelNotes.push({ kind: diag.kind, text });
      else keyNotes.push(text);
    }

    let modelState: DiagState;
    let modelDetail: string;
    if (endpointBlocked) {
      modelState = "failed";
      modelDetail = endpointFailure;
    } else if (configured) {
      const providerSource = llm.sources.provider ? LLM_LAYER_TEXT[llm.sources.provider] : "?";
      const modelSource = llm.sources.model ? LLM_LAYER_TEXT[llm.sources.model] : "?";
      modelState = "ready";
      modelDetail = `${providerLabel(llm.provider ?? "?")}/${llmKeyLabel(llm.model ?? "?")}（来源：${providerSource} / ${modelSource}）`;
    } else {
      modelState = "unconfigured";
      modelDetail = "没配模型；ans chat / consolidate 要用它（ans llm 配）";
    }
    // 「没写 api」或「api 值非法」已经在那行失败句里；其它值说明仍然要保留。
    const notes = endpointBlocked
      ? modelNotes.filter((note) => note.kind !== "base-url-without-api" && note.kind !== "api-invalid")
      : modelNotes;
    if (notes.length > 0) modelDetail += "；" + notes.map((note) => note.text).join("；");
    report.add({
      layer: "capability",
      name: "模型配置",
      state: modelState,
      mode: "offline",
      detail: modelDetail,
    });

    let keyState: DiagState;
    let keyDetail: string;
    if (llm.apiKey) {
      keyState = "ready";
      keyDetail = "有（来源：" + (llm.sources.apiKey ? LLM_KEY_SOURCE_TEXT[llm.sources.apiKey] : "?") + "）";
    } else {
      keyState = "unconfigured";
      keyDetail = "没配；模型调用会失败（ans auth 配）";
    }
    if (!llm.apiKey && llm.hasStoredModelCredential &&
      !llm.valueDiagnostics.some((diag) => diag.kind === "key-endpoint-mismatch" && diag.layer === "credentials")) {
      keyNotes.push("凭据文件 " + userCredentialsPath(configHome) + " 里存着模型 key，但没生效");
    }
    if (keyNotes.length > 0) keyDetail += "；" + keyNotes.join("；");
    report.add({
      layer: "capability",
      name: "模型密钥",
      state: keyState,
      mode: "offline",
      detail: keyDetail,
    });
    report.add({
      layer: "capability",
      name: "真实模型调用",
      state: "unchecked",
      mode: "live",
      // 模型不验：真调一次要花钱，/models 类接口也没实测。
      detail: live
        ? "没验：真调一次要花钱，/models 类接口也没实测；要验就用 ans chat"
        : "doctor 不联网；要验真调用就用 ans chat",
    });
    report.add({
      layer: "capability",
      name: "真实检索调用",
      state: "unchecked",
      mode: "live",
      detail: live
        ? "没跑真搜索（--live 也不花额度）；检索入口见「信息源」那几行的实测结论"
        : "doctor 不联网；要验真检索就用 ans search",
    });
  }
  {
    const dirs = domainSearchDirs(process.env, cwd);
    const found = listDomainTomls(dirs);
    const parsedDomains = new Map<string, { dir: string; schema?: ReturnType<typeof loadDomainByNameIn>; error?: unknown }>();
    for (const [file, dir] of found) {
      const domainName = file.replace(/\.toml$/, "");
      try {
        parsedDomains.set(file, { dir, schema: loadDomainByNameIn(domainName, dirs) });
      } catch (error) {
        parsedDomains.set(file, { dir, error });
      }
    }

    const active = resolveActiveDomain();
    const constraint = resolveDomainConstraint({
      name: active.name,
      declared: active.declared,
      dirs,
    });
    if (constraint.state === "established") {
      const schema = constraint.schema;
      report.add({
        layer: "capability",
        name: `当前领域 ${active.name}`,
        state: "ready",
        mode: "offline",
        detail: `当前生效：${schema.name}（${domainTomlPath(cwd, active.name, dirs, process.env)}）${active.declared ? "" : "（没指定，用默认）"}`,
      });
      report.add({
        layer: "capability",
        name: "领域 sources.enabled",
        state: schema.sources.enabled.length > 0 ? "ready" : "failed",
        mode: "offline",
        detail: schema.sources.enabled.join(",") || "(空)",
      });
      const installedSkills = new Set<string>();
      const manifestErrors: string[] = [];
      const seenRoots = new Set<string>();
      for (const project of [false, true]) {
        const scopeOpts = { home: configHome, cwd, project };
        const root = managedSkillsRoot(scopeOpts);
        if (seenRoots.has(root)) continue;
        seenRoots.add(root);
        try {
          for (const skill of readInstalledSkillsReadOnly(scopeOpts)) {
            installedSkills.add(skill.name);
          }
        } catch (error) {
          manifestErrors.push(`${project ? "项目级" : "用户级"}清单读不出：${errorText(error).slice(0, 80)}`);
        }
      }
      const allActiveInDomains = new Set<string>(schema.skills.active);
      for (const entry of parsedDomains.values()) {
        if (entry.schema) {
          for (const s of entry.schema.skills.active) allActiveInDomains.add(s);
        }
      }
      const activeNotInstalled = schema.skills.active.filter((s) => !installedSkills.has(s));
      const installedNotInAnyDomain = [...installedSkills].filter((s) => !allActiveInDomains.has(s)).sort();
      const hasToolRequires = Boolean(schema.skills.toolRequires && Object.keys(schema.skills.toolRequires).length > 0);
      const skillNotes: string[] = [...manifestErrors];
      if (hasToolRequires && manifestErrors.length === 0 && activeNotInstalled.length > 0) {
        skillNotes.push(
          `清单里没这几个名字：${activeNotInstalled.join("、")}，筛工具只看域 TOML，不读 ${MANAGED_SKILLS_REL_PATH}`,
        );
      }
      if (installedNotInAnyDomain.length > 0) {
        skillNotes.push(
          `装了但没在任何域里启用：${installedNotInAnyDomain.join("、")}，只供宿主直接读`,
        );
      }
      const baseSkillsDetail = schema.skills.active.join("、") || "这个域没有启用技能";
      report.add({
        layer: "capability",
        name: "领域 skills.active",
        state: schema.skills.active.length > 0 ? "ready" : "unconfigured",
        mode: "offline",
        detail: skillNotes.length > 0 ? `${baseSkillsDetail}（${skillNotes.join("；")}）` : baseSkillsDetail,
      });
      report.add({
        layer: "capability",
        name: "领域 hooks.toolWhitelist",
        state: schema.hooks.toolWhitelist.length > 0 ? "ready" : "unconfigured",
        mode: "offline",
        detail: schema.hooks.toolWhitelist.length > 0
          ? `${schema.hooks.toolWhitelist.length} 个工具`
          : "没设白名单上限：所有工具都放行（声明了 toolRequires 时才按启用技能的工具集过滤）",
      });
      report.add({
        layer: "capability",
        name: "领域 prompts",
        state: (schema.prompts?.length ?? 0) > 0 ? "ready" : "unconfigured",
        mode: "offline",
        detail: `${schema.prompts?.length ?? 0} 条提示词`,
      });
      report.add({
        layer: "capability",
        name: "领域 rag.adapter",
        state: schema.rag.adapter.length > 0 ? "ready" : "failed",
        mode: "offline",
        detail: schema.rag.adapter,
      });
      if (schema.sources.urlAllowlist?.length) {
        report.add({
          layer: "capability",
          name: "领域 urlAllowlist",
          state: "ready",
          mode: "offline",
          detail: schema.sources.urlAllowlist.join(", "),
        });
      }
    } else if (constraint.state === "failed") {
      report.add({
        layer: "capability",
        name: `当前领域 ${active.name}`,
        state: constraint.fatal ? "failed" : "unconfigured",
        mode: "offline",
        detail: constraint.fatal
          ? `声明了但建不起来，运行时会被拦住：${constraint.reason}。修：ans domain <上面列的名字>`
          : `没指定领域，默认域也不存在：${constraint.reason}。这是合法状态，只是不做领域过滤`,
      });
    } else {
      report.add({
        layer: "capability",
        name: "当前领域",
        state: "unconfigured",
        mode: "offline",
        detail: "没指定领域，也不做领域过滤；想限定就 ans domain <名字>",
      });
    }
    if (found.size === 0) {
      report.add({
        layer: "capability",
        name: "领域文件发现",
        state: "failed",
        mode: "offline",
        detail: "解析链上没找到任何 domains/*.toml；装完整产品应该带一个",
      });
    }
    for (const [file, parsed] of parsedDomains) {
      if (parsed.schema) {
        report.add({
          layer: "capability",
          name: `领域文件 ${file.replace(/\.toml$/, "")}`,
          state: parsed.schema.name.length > 0 ? "ready" : "failed",
          mode: "offline",
          detail: parsed.dir,
        });
      } else {
        report.add({
          layer: "capability",
          name: `领域文件 ${file}`,
          state: "failed",
          mode: "offline",
          detail: errorText(parsed.error).slice(0, 160),
        });
      }
    }
  }

  // ── 宿主层 ────────────────────────────────────────────────────────────
  for (const hostId of listHostIds()) {
    const host = getHost(hostId);
    if (!host) continue;
    try {
      const plan = computePlan(host, "connect", { projectRoot: cwd, home: configHome });
      const roots = new Set(plan.files.map((file) => wiringRoot(file.file.scope, cwd, configHome)));
      const interrupted = [...roots].map((root) => findInterrupted(root, host.id)).find(Boolean);
      const units = plan.files.flatMap((file) => file.units);
      const conflicts = units.filter((unit) => unit.action === "conflict" || unit.action === "blocked");
      const pending = units.filter((unit) => unit.action === "add" || unit.action === "replace");
      const wired = !interrupted && conflicts.length === 0 && pending.length === 0;
      if (interrupted) {
        report.add({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "failed",
          mode: "offline",
          detail: `上次 ${interrupted.op} 没收尾；先跑 ans host repair ${host.id}`,
        });
      } else if (conflicts.length > 0) {
        report.add({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "failed",
          mode: "offline",
          detail: `${conflicts.length} 处冲突/读不了，不能覆盖；先看 ans host preview ${host.id}`,
        });
      } else if (pending.length > 0) {
        report.add({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "unconfigured",
          mode: "offline",
          detail: `还没接入；要接就跑 ans host connect ${host.id}`,
        });
      } else {
        report.add({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "ready",
          mode: "offline",
          detail: "配置在位，和候选一致",
        });
      }
      if (wired) {
        report.add({
          layer: "host",
          name: `宿主 ${host.id} 待信任`,
          state: "unchecked",
          mode: "live",
          detail: `宿主那边还要人做的：${host.todoAfterConnect.join("；")}——doctor 核不了，只能由人在宿主里确认`,
        });
      }
      report.add({
        layer: "host",
        name: `宿主 ${host.id} 实际连接`,
        state: "unchecked",
        mode: "live",
        detail: "doctor 不启动宿主；真正跑一轮要在宿主里确认",
      });
    } catch (error) {
      report.add({
        layer: "host",
        name: `宿主 ${host.id} 配置`,
        state: "failed",
        mode: "offline",
        detail: errorText(error).slice(0, 160),
      });
    }
  }
  {
    const history = readSwitchHistory();
    const latest = history[0];
    if (!latest) {
      report.add({
        layer: "host",
        name: "换版后待重连",
        state: "unconfigured",
        mode: "offline",
        detail: "还没有换版记录",
      });
    } else {
      const pending = latest.pendingReconnect.length + latest.unknownReconnect.length;
      report.add({
        layer: "host",
        name: "换版后待重连",
        state: pending === 0 ? "ready" : "unconfigured",
        mode: "offline",
        detail:
          pending === 0
            ? "上一轮换版没有留下待重连的入口"
            : `${pending} 个入口还活着，重启/重连后才用上新版；ans upgrade 里看明细`,
      });
    }
  }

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
