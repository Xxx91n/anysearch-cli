// 能力层：六段各自产出一个行数组，produceCapability 按固定顺序拼起来。
//
// Design: 六段的顺序就是报告里行的顺序，改顺序等于改输出。凭据、家目录、env 和
// --live 的端点都由命令层经 ctx 传进来，层里不自己读。

import { errorText } from "../../error-text";
import {
  isProbeProviderId,
  probeProviderAuth,
  type ProbeOutcome,
} from "@anysearch-cli/retriever/providers";
import {
  SEARCH_PROVIDER_IDS,
  SqliteSessionStore,
  domainTomlPath,
  listDomainTomls,
  loadDomainByNameIn,
  loadDomainFromString,
  userCredentialsPath,
  type DomainSchema,
  type ResolvedSearchCredentials,
  type SearchProviderId,
} from "@anysearch-cli/store";
import {
  classifyProviderBuildError,
  findCatalogModel,
  isProviderName,
  PROVIDER_CONSTRUCTORS,
  resolveDomainConstraint,
} from "@anysearch-cli/kernel";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { existsSync } from "node:fs";
import { domainSearchDirs } from "../../db";
import {
  apiValueProblems,
  BASE_URL_SOURCE,
  bindingCommand,
  bindingRetarget,
  displayEndpoint,
  LLM_API_VALUES,
  llmKeyLabel,
  normalizeBindingEndpoint,
  providerLabel,
  PROJECT_LLM_KEYS,
  REQUIRED_LLM_KEYS,
  resolveLlmConfig,
  type LlmConfigFileState,
  type LlmConfigFileStatus,
  type LlmFileDiagnostic,
  type LlmFileDiagnosticKind,
  type LlmFileFault,
  type LlmLayer,
  type LlmValueDiagnostic,
  type LlmValueDiagnosticKind,
  type ResolvedLlmConfig,
} from "@anysearch-cli/store";
import { MODELS_COMMAND, modelsCommand } from "../llm-text.js";
import type { DiagEntry, DiagState } from "../../diagnostics";
import { MANAGED_SKILLS_REL_PATH, managedSkillsRoot, readInstalledSkillsReadOnly } from "../../skill-store";
import { probeDetail, probeState } from "../../probe-report";
import { BROKEN_FILE_LABEL, describeCredentialSource, describeUnconfiguredSource } from "../search-abstain";
import { BACKFILL_COMMAND } from "../memory";
import type { DoctorContext } from "./context";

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

/** 第一段：三家搜索 provider 的构造器。只证明建得起来；联网和 key 是否有效另见「信息源」。 */
function produceProviders(credentials: ResolvedSearchCredentials): DiagEntry[] {
  const entries: DiagEntry[] = [];
  // 凭据要显式传进去：key 存在 ~/.ans/credentials.json 里是产品推荐的做法，
  // 只回落到环境变量的构造器会把这类机器误判成失败。规则和运行时一致。
  // 构造表只有 kernel 那一份，别在这儿再抄一遍；下面那个 catch 只按「配没配 key」
  // 给构造失败分个类。
  for (const id of SEARCH_PROVIDER_IDS) {
    try {
      const instance = PROVIDER_CONSTRUCTORS[id](credentials);
      // 这一行只证明构造器能建；联网和 key 是否有效不在这里验。
      entries.push({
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
      entries.push({
        layer: "capability",
        name: `provider ${id}`,
        state: "failed",
        mode: "offline",
        detail,
      });
    }
  }
  return entries;
}

/** 第二段：内存库冒烟——建会话、写一条、FTS 搜回来；向量臂单开一行。 */
async function produceMemorySmoke(): Promise<DiagEntry[]> {
  const entries: DiagEntry[] = [];
  // 构造器自己会建表、跑列迁移、加载原生模块，任何一步都可能抛。放在 try
  // 外面就是整轮 doctor 崩掉、前面查过的一行都出不来。
  let store: SqliteSessionStore | undefined;
  try {
    store = new SqliteSessionStore(":memory:");
    const session = await store.createSession("doctor");
    await store.append(session.id, { role: "user", content: "doctor smoke test" });
    const hits = await store.searchFts5(session.id, "doctor");
    entries.push({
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
        entries.push({
          layer: "capability",
          name: "vector arm",
          state: "unconfigured",
          mode: "offline",
          detail: `@anysearch-cli/embedding absent — FTS-only; enable: npm i -g @anysearch-cli/embedding (pnpm add -g @anysearch-cli/embedding) && ${BACKFILL_COMMAND}`,
        });
      } else {
        entries.push({
          layer: "capability",
          name: "vector arm",
          state: "ready",
          mode: "offline",
          detail: `present embeds=${telemetry.embeds} failures=${telemetry.failures}${telemetry.circuitOpen ? " circuitOpen" : ""}`,
        });
      }
    } catch (error) {
      entries.push({
        layer: "capability",
        name: "vector arm",
        state: "failed",
        mode: "offline",
        detail: errorText(error).slice(0, 160),
      });
    }
  } catch (error) {
    entries.push({
      layer: "capability",
      name: "内存会话库",
      state: "failed",
      mode: "offline",
      detail: errorText(error).slice(0, 160),
    });
  } finally {
    store?.close();
  }
  return entries;
}

/** 第三段：内置 TOML 的解析冒烟。跟用户磁盘上的领域文件无关。 */
function produceTomlParse(): DiagEntry[] {
  const entries: DiagEntry[] = [];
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
    entries.push({
      layer: "capability",
      name: "领域 TOML 解析",
      state: schema.name === "doctor" && schema.rag.adapter === "none" ? "ready" : "failed",
      mode: "offline",
      detail: `name=${schema.name} rag=${schema.rag.adapter} skills=${schema.skills.active.join(",")}`,
    });
  } catch (error) {
    entries.push({
      layer: "capability",
      name: "领域 TOML 解析",
      state: "failed",
      mode: "offline",
      detail: errorText(error).slice(0, 160),
    });
  }
  return entries;
}

/** 第四段：凭据文件本身 + 三家信息源；--live 时才跑免费面探针。 */
async function produceCredentialRows(
  ctx: Pick<DoctorContext, "configHome" | "credentials" | "credentialFile" | "live" | "endpoints">,
): Promise<DiagEntry[]> {
  const { credentialFile, credentials, configHome, live, endpoints } = ctx;
  const entries: DiagEntry[] = [];
  const credentialsPath = userCredentialsPath(configHome);
  if (credentialFile.error) {
    entries.push({
      layer: "capability",
      name: "user credential file",
      state: "failed",
      mode: "offline",
      detail: credentialFile.error,
    });
  } else {
    entries.push({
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
        const endpoint = endpoints?.[provider]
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
      entries.push({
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
      entries.push({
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
      entries.push({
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
      entries.push({
        layer: "capability",
        name: `信息源 ${provider}`,
        state: "unchecked",
        mode: "live",
        detail: `${source}；这家还没有免费面探针，没验`,
      });
      continue;
    }
    entries.push({
      layer: "capability",
      name: `信息源 ${provider}`,
      state: probeState(outcome),
      mode: "live",
      detail: `${source}；${probeDetail(outcome)}`,
      ...(outcome.undetectable.length > 0 ? { undetectable: [...outcome.undetectable] } : {}),
    });
  }
  return entries;
}

/** 第五段：模型配置、密钥，以及两条「没去验」的真调用行。 */
async function produceModelRows(
  ctx: Pick<DoctorContext, "cwd" | "configHome" | "credentialFile" | "live" | "env">,
): Promise<DiagEntry[]> {
  const { cwd, configHome, credentialFile, live, env } = ctx;
  const entries: DiagEntry[] = [];
  // 模型解析器拿同一份已解析结果：它不再读盘，也不再就这份文件报第二条。
  // 原始 warning 不再进 doctor：每一类都由下面的行和 fact 说明，避免英文句子漏出来。
  const llm = resolveLlmConfig({
    cwd,
    home: configHome,
    env,
    credentialsFile: credentialFile,
    warn: () => {},
  });
  const configured = Boolean(llm.provider && llm.model);
  // 只有最终没有生效的 api 才值得说；某层写了非法值、下层又给了合法值时，
  // 配置本身是可用的，不能提示成「当前值坏了」。
  const invalidApiLayers = llm.api === undefined
    ? apiValueProblems(llm).map((problem) => LLM_LAYER_TEXT[problem.layer])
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
  for (const entry of fileRows) entries.push(entry);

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
  // A paired custom endpoint (baseUrl + api) owns its own catalog and is not
  // judged here (the endpoint itself is checked above). Without one, an
  // unknown provider or a model absent from PI's catalog cannot start.
  if (!llm.baseUrl && llm.provider && llm.model) {
    if (!isProviderName(llm.provider)) {
      modelState = "failed";
      modelDetail += "；厂商 " + providerLabel(llm.provider) + " 不在支持列表（" + MODELS_COMMAND + " 看有哪些）";
    } else {
      try {
        if (!(await findCatalogModel(llm.provider, llm.model))) {
          modelState = "failed";
          modelDetail += "；模型 " + llmKeyLabel(llm.model) + " 不在当前 PI 模型清单（" + modelsCommand(llm.provider) + " 看可用）";
        }
      } catch {
        // An unreadable catalog is not evidence the model is gone, but it is also
        // not a pass: say the row was not checked instead of printing OK.
        modelState = "unchecked";
        modelDetail += "；模型清单读不了，这条没验";
      }
    }
  }
  entries.push({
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
  entries.push({
    layer: "capability",
    name: "模型密钥",
    state: keyState,
    mode: "offline",
    detail: keyDetail,
  });
  entries.push({
    layer: "capability",
    name: "真实模型调用",
    state: "unchecked",
    mode: "live",
    // 模型不验：真调一次要花钱，/models 类接口也没实测。
    detail: live
      ? "没验：真调一次要花钱，/models 类接口也没实测；要验就用 ans chat"
      : "doctor 不联网；要验真调用就用 ans chat",
  });
  entries.push({
    layer: "capability",
    name: "真实检索调用",
    state: "unchecked",
    mode: "live",
    detail: live
      ? "没跑真搜索（--live 也不花额度）；检索入口见「信息源」那几行的实测结论"
      : "doctor 不联网；要验真检索就用 ans search",
  });
  return entries;
}

/** 第六段：当前领域、领域文件、sources.enabled、urlAllowlist、技能清单和领域约束。 */
function produceDomainRows(
  ctx: Pick<DoctorContext, "cwd" | "configHome" | "env">,
): DiagEntry[] {
  const { cwd, configHome, env } = ctx;
  const entries: DiagEntry[] = [];
  const dirs = domainSearchDirs(env, cwd);
  const found = listDomainTomls(dirs);
  const parsedDomains = new Map<string, { dir: string; schema?: DomainSchema; error?: unknown }>();
  for (const [file, dir] of found) {
    const domainName = file.replace(/\.toml$/, "");
    try {
      parsedDomains.set(file, { dir, schema: loadDomainByNameIn(domainName, dirs) });
    } catch (error) {
      parsedDomains.set(file, { dir, error });
    }
  }

  const active = resolveActiveDomain(env);
  const constraint = resolveDomainConstraint({
    name: active.name,
    declared: active.declared,
    dirs,
  });
  if (constraint.state === "established") {
    const schema = constraint.schema;
    entries.push({
      layer: "capability",
      name: `当前领域 ${active.name}`,
      state: "ready",
      mode: "offline",
      detail: `当前生效：${schema.name}（${domainTomlPath(cwd, active.name, dirs, env)}）${active.declared ? "" : "（没指定，用默认）"}`,
    });
    entries.push({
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
      // Design: doctor 看不见 agent 的技能目录，所以不替宿主下结论，只指路到 ans skill --help。
      skillNotes.push(
        `装了但没在任何域里启用：${installedNotInAnyDomain.join("、")}`,
        "要 agent 读，拷到 agent 的技能目录，见 ans skill --help",
      );
    }
    const baseSkillsDetail = schema.skills.active.join("、") || "这个域没有启用技能";
    entries.push({
      layer: "capability",
      name: "领域 skills.active",
      state: schema.skills.active.length > 0 ? "ready" : "unconfigured",
      mode: "offline",
      detail: skillNotes.length > 0 ? `${baseSkillsDetail}（${skillNotes.join("；")}）` : baseSkillsDetail,
    });
    entries.push({
      layer: "capability",
      name: "领域 hooks.toolWhitelist",
      state: schema.hooks.toolWhitelist.length > 0 ? "ready" : "unconfigured",
      mode: "offline",
      detail: schema.hooks.toolWhitelist.length > 0
        ? `${schema.hooks.toolWhitelist.length} 个工具`
        : "没设白名单上限：所有工具都放行（声明了 toolRequires 时才按启用技能的工具集过滤）",
    });
    entries.push({
      layer: "capability",
      name: "领域 prompts",
      state: (schema.prompts?.length ?? 0) > 0 ? "ready" : "unconfigured",
      mode: "offline",
      detail: `${schema.prompts?.length ?? 0} 条提示词`,
    });
    entries.push({
      layer: "capability",
      name: "领域 rag.adapter",
      state: schema.rag.adapter.length > 0 ? "ready" : "failed",
      mode: "offline",
      detail: schema.rag.adapter,
    });
    if (schema.sources.urlAllowlist?.length) {
      entries.push({
        layer: "capability",
        name: "领域 urlAllowlist",
        state: "ready",
        mode: "offline",
        detail: schema.sources.urlAllowlist.join(", "),
      });
    }
  } else if (constraint.state === "failed") {
    entries.push({
      layer: "capability",
      name: `当前领域 ${active.name}`,
      state: constraint.fatal ? "failed" : "unconfigured",
      mode: "offline",
      detail: constraint.fatal
        ? `声明了但建不起来，运行时会被拦住：${constraint.reason}。修：ans domain <上面列的名字>`
        : `没指定领域，默认域也不存在：${constraint.reason}。这是合法状态，只是不做领域过滤`,
    });
  } else {
    entries.push({
      layer: "capability",
      name: "当前领域",
      state: "unconfigured",
      mode: "offline",
      detail: "没指定领域，也不做领域过滤；想限定就 ans domain <名字>",
    });
  }
  if (found.size === 0) {
    entries.push({
      layer: "capability",
      name: "领域文件发现",
      state: "failed",
      mode: "offline",
      detail: "解析链上没找到任何 domains/*.toml；装完整产品应该带一个",
    });
  }
  for (const [file, parsed] of parsedDomains) {
    if (parsed.schema) {
      entries.push({
        layer: "capability",
        name: `领域文件 ${file.replace(/\.toml$/, "")}`,
        state: parsed.schema.name.length > 0 ? "ready" : "failed",
        mode: "offline",
        detail: parsed.dir,
      });
    } else {
      entries.push({
        layer: "capability",
        name: `领域文件 ${file}`,
        state: "failed",
        mode: "offline",
        detail: errorText(parsed.error).slice(0, 160),
      });
    }
  }
  return entries;
}

/** 能力层入口：六段按固定顺序产出一串行；顺序就是输出契约，别重排。 */
export async function produceCapability(ctx: DoctorContext): Promise<DiagEntry[]> {
  return [
    ...produceProviders(ctx.credentials),
    ...(await produceMemorySmoke()),
    ...produceTomlParse(),
    ...(await produceCredentialRows(ctx)),
    ...(await produceModelRows(ctx)),
    ...produceDomainRows(ctx),
  ];
}
