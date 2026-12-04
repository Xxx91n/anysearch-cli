// 宿主注册表：每个宿主的接线目标和候选条目。
// 候选命令用完整安装自带的 bin（装一次就全有，不用另装全局插件包），各宿主
// 的 schema、matcher、envelope 按真实协议保留，不做宿主间通用化。

import type { JsoncPath } from "./jsonc-edit.js";
import { accessSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** 一个写入单元：宿主配置文件里「归属本工具」的一块内容。 */
export type UnitDef =
  | {
    /** JSON 对象键：键名只是槽位（如 mcpServers.anysearch、顶层 anysearch），归属按内容判。 */
    type: "json-key";
    id: string;
    path: JsoncPath;
    candidate: unknown;
  }
  | {
    /** JSON hooks 数组元素：path 指向数组，条目按 command 认 bin 判归属。 */
    type: "json-hook-array";
    id: string;
    path: JsoncPath;
    candidate: unknown;
  }
  | {
    /** TOML 命名表：[mcp_servers.anysearch] 表名只是槽位，归属按内容判。 */
    type: "toml-named-table";
    id: string;
    name: string;
    candidate: Record<string, unknown>;
  }
  | {
    /** TOML 数组表段：[[hooks.<Event>]]，段内 hooks[].command 认 bin 判归属。 */
    type: "toml-array-table";
    id: string;
    name: string;
    candidate: Record<string, unknown>;
  }
  | {
    /** 整份文件都是我们的（规则档）：识别不看内容，整份原文就是归属证明。 */
    type: "whole-file";
    id: string;
    candidate: string;
  };

export interface HostFileDef {
  /** 账本分桶；没有 userRoot 时也用作目标文件根。 */
  scope: "project" | "user";
  /** 宿主用户级配置根的覆盖；不是 GLOSSARY 的用户根（~/.ans）。没设时用 home 下的 fallback。 */
  userRoot?: { env: string; fallback: string };
  /** 相对目标文件根（userRoot 或 scope 根）的路径。 */
  relPath: string;
  format: "jsonc" | "toml" | "markdown";
  units: UnitDef[];
}

export interface HostDef {
  id: string;
  /** 宿主显示名。 */
  title: string;
  /** wired = 接 MCP / 钩子；instruction = 只落一份只读规则档。 */
  tier: "wired" | "instruction";
  /** 接入完成后列出的待办（信任/重启等）。 */
  todoAfterConnect: string[];
  files: HostFileDef[];
}

// ---------------------------------------------------------------------------
// 候选条目：与各宿主专文/仓库模板一致的固定形态
// ---------------------------------------------------------------------------

/** Claude/CodeBuddy 项目 mcp.json 里的 MCP 注册（空 env 是故意的：子进程继承宿主环境，密钥不落文件）。 */
const MCP_SERVER_CANDIDATE = { command: "ans-mcp", args: [], env: {} };

/** Claude Code 项目 .claude/settings.json 的三个 hook 事件（官方 schema；matcher 全量）。 */
const CLAUDE_HOOK_UNITS: UnitDef[] = [
  {
    type: "json-hook-array", id: "hook:PreToolUse", path: ["hooks", "PreToolUse"],
    candidate: { matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 5 }] },
  },
  {
    type: "json-hook-array", id: "hook:PostToolUse", path: ["hooks", "PostToolUse"],
    candidate: { matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 10 }] },
  },
  {
    type: "json-hook-array", id: "hook:SessionStart", path: ["hooks", "SessionStart"],
    candidate: { matcher: "startup", hooks: [{ type: "command", command: "ans-hook-session-start --envelope", timeout: 5 }] },
  },
];

/** CodeBuddy 项目 .codebuddy/settings.json 的三个事件。
 * 命令用完整安装自带的 ans-hook-codebuddy bin（不用另装全局插件包）。 */
const CODEBUDDY_MATCHER = "search_web|research_web|recall_memory|query_knowledge|ans_chat";
const CODEBUDDY_HOOK_UNITS: UnitDef[] = [
  {
    type: "json-hook-array", id: "hook:PreToolUse", path: ["hooks", "PreToolUse"],
    candidate: { matcher: CODEBUDDY_MATCHER, hooks: [{ type: "command", command: "ans-hook-codebuddy", timeout: 5 }] },
  },
  {
    type: "json-hook-array", id: "hook:PostToolUse", path: ["hooks", "PostToolUse"],
    candidate: { matcher: CODEBUDDY_MATCHER, hooks: [{ type: "command", command: "ans-hook-codebuddy", timeout: 10 }] },
  },
  {
    type: "json-hook-array", id: "hook:SessionStart", path: ["hooks", "SessionStart"],
    candidate: { matcher: "*", hooks: [{ type: "command", command: "ans-hook-codebuddy", timeout: 5 }] },
  },
];

/** Codex 用户 config.toml：MCP 注册 + 三个 [[hooks.<Event>]] 段（官方 schema、全匹配正则）。 */
const CODEX_MATCHER = ".*(search_web|research_web|recall_memory|query_knowledge|ans_chat)$";
const CODEX_FILES_UNITS: UnitDef[] = [
  {
    type: "toml-named-table", id: "mcp:anysearch", name: "mcp_servers.anysearch",
    candidate: { command: "ans-mcp", startup_timeout_sec: 60 },
  },
  {
    type: "toml-array-table", id: "hook:SessionStart", name: "hooks.SessionStart",
    candidate: { matcher: "startup", hooks: [{ type: "command", command: "ans-hook-session-start --envelope", timeout: 5 }] },
  },
  {
    type: "toml-array-table", id: "hook:PreToolUse", name: "hooks.PreToolUse",
    candidate: { matcher: CODEX_MATCHER, hooks: [{ type: "command", command: "ans-hook-codex", timeout: 5 }] },
  },
  {
    type: "toml-array-table", id: "hook:PostToolUse", name: "hooks.PostToolUse",
    candidate: { matcher: CODEX_MATCHER, hooks: [{ type: "command", command: "ans-hook-codex", timeout: 10 }] },
  },
];

/**
 * instruction 宿主的只读规则档：教 agent 跑 `ans` CLI。这些宿主不接 MCP，
 * `ans_*` 工具不存在，所以正文只写命令行，不写工具名。
 * Design: 候选是数据不是代码——加宿主只加一行，不新增渲染器；正文用 CLI 的
 * 稳定动词（search / chat / consolidate），参数细节留给 `ans --help`。
 */
export const INSTRUCTION_SKILL = `---
name: ans
description: Search the web, run deep research, recall earlier results, query an organization knowledge base, and save selected materials as long-term knowledge with the \`ans\` command-line tool. Use when the user asks to look something up, research a topic, check current events, or reuse earlier research.
---

# ans

Use the \`ans\` CLI from the shell. This host has no anysearch MCP tools, so
the tool names other hosts see do not exist here.

## When to use

- The user asks to search the web, research a topic, or check current events
- The user needs citations before relying on a result
- The user wants earlier research from local memory
- The answer should come from the organization's own knowledge base
- The work needs several steps, or the results are worth keeping

## Commands

- \`ans search --json "<query>"\` searches the web across several sources,
  drops duplicates and merges the ranked lists. Read the JSON on stdout.
- \`ans chat -p "<prompt>"\` runs one agent turn with retrieval. It can call
  tools in a row and answers with citations when the sources provide them.
- \`ans consolidate --session <id>\` or \`ans consolidate --memory <id>\` saves
  selected materials as long-term knowledge. A scope is required; there is no
  "consolidate everything". It applies by default; add \`--dry-run\` to preview.

## Rules

- Prefer \`--json\` with \`ans search\`: stdout is one JSON document, notes go
  to stderr.
- Do not invent ids. Pass a session id or stored material ids you actually hold.
- Exit code 2 means the arguments are wrong; read stderr instead of retrying.
- If \`ans\` is missing, say so; do not claim a search happened.
`;

/** Antigravity CLI 用户 hooks.json：named-hook map，顶层 anysearch 键只是槽位，归属按内容判。 */
const ANTIGRAVITY_MATCHER = "call_mcp_tool|.*ans_.*|.*search_web|.*research_web|.*recall_memory|.*query_knowledge";
const ANTIGRAVITY_CANDIDATE = {
  PreToolUse: [{ matcher: ANTIGRAVITY_MATCHER, hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse", timeout: 5 }] }],
  PostToolUse: [{ matcher: ANTIGRAVITY_MATCHER, hooks: [{ type: "command", command: "ans-hook-antigravity PostToolUse", timeout: 10 }] }],
  PreInvocation: [{ type: "command", command: "ans-hook-antigravity PreInvocation", timeout: 5 }],
  PostInvocation: [{ type: "command", command: "ans-hook-antigravity PostInvocation", timeout: 10 }],
  Stop: [{ type: "command", command: "ans-hook-antigravity Stop", timeout: 5 }],
};

// ---------------------------------------------------------------------------
// 注册表
// ---------------------------------------------------------------------------

export const HOSTS: Record<string, HostDef> = {
  claude: {
    id: "claude",
    title: "Claude Code",
    tier: "wired",
    todoAfterConnect: [
      "仓库验证过的用法是 headless 显式传 --mcp-config mcp.json；交互式 Claude Code 是否自动发现这个文件没验过，别当成已生效。",
      "在 Claude Code 里对项目配置确认信任（首次会弹确认）。",
      "重启 Claude Code 会话后 hooks 才生效。",
      "钩子命令走 PATH 上的 ans-hook-claude / ans-hook-session-start（完整安装提供）。",
    ],
    files: [
      {
        scope: "project", relPath: "mcp.json", format: "jsonc",
        units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: MCP_SERVER_CANDIDATE }],
      },
      {
        scope: "project", relPath: ".claude/settings.json", format: "jsonc",
        units: CLAUDE_HOOK_UNITS,
      },
    ],
  },
  codebuddy: {
    id: "codebuddy",
    title: "CodeBuddy Code",
    tier: "wired",
    todoAfterConnect: [
      "仓库验证过的用法是 headless 显式传 --mcp-config mcp.json --strict-mcp-config；交互式 CodeBuddy 是否自动发现这个文件没验过，别当成已生效。",
      "重启 CodeBuddy 会话后 hooks 才生效。",
      "hooks 命令走完整安装自带的 ans-hook-codebuddy bin（不要求另装插件包）。",
    ],
    files: [
      {
        scope: "project", relPath: "mcp.json", format: "jsonc",
        units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: MCP_SERVER_CANDIDATE }],
      },
      {
        scope: "project", relPath: ".codebuddy/settings.json", format: "jsonc",
        units: CODEBUDDY_HOOK_UNITS,
      },
    ],
  },
  codex: {
    id: "codex",
    title: "Codex CLI",
    tier: "wired",
    todoAfterConnect: [
      "Codex 需要开启 [features].hooks 才执行 hooks；本工具不替宿主改这个开关，请自行确认。",
      "项目级 .codex/hooks.json 需要宿主信任该项目（[projects] trust_level）。",
      "重启 codex 后配置才生效。",
    ],
    files: [
      {
        scope: "user", userRoot: { env: "CODEX_HOME", fallback: ".codex" }, relPath: "config.toml", format: "toml",
        units: CODEX_FILES_UNITS,
      },
    ],
  },
  antigravity: {
    id: "antigravity",
    title: "Antigravity CLI",
    tier: "wired",
    todoAfterConnect: [
      "重启 Antigravity CLI 后 hooks 才生效。",
      "规则兜底文件 .antigravity/rules/anysearch.mdc 由钩子运行时自动写，不用接线工具管。",
    ],
    files: [
      {
        scope: "user", relPath: ".gemini/antigravity-cli/hooks.json", format: "jsonc",
        units: [{ type: "json-key", id: "named:anysearch", path: ["anysearch"], candidate: ANTIGRAVITY_CANDIDATE }],
      },
    ],
  },
  // 以下两个是纯 instruction 宿主：不接 MCP、没有钩子，只落一份只读规则档。
  // 技能根用宿主自己的目录，不共用 `.agents/skills`；wired 宿主先不装这份技能
  //（插件形态已经带 SKILL.md），追加行是数据不是代码。
  windsurf: {
    id: "windsurf",
    title: "WindSurf",
    tier: "instruction",
    todoAfterConnect: [
      "重启 WindSurf 后才会重新读取技能目录。",
      "规则档教 agent 跑 ans CLI；这台宿主没有 MCP 工具，ans_* 名字用不了。",
    ],
    files: [
      {
        scope: "user", relPath: ".windsurf/skills/ans/SKILL.md", format: "markdown",
        units: [{ type: "whole-file", id: "skill:ans", candidate: INSTRUCTION_SKILL }],
      },
    ],
  },
  kiro: {
    id: "kiro",
    title: "Kiro",
    tier: "instruction",
    todoAfterConnect: [
      "重启 Kiro 后才会重新读取技能目录。",
      "规则档教 agent 跑 ans CLI；这台宿主没有 MCP 工具，ans_* 名字用不了。",
    ],
    files: [
      {
        scope: "user", relPath: ".kiro/skills/ans/SKILL.md", format: "markdown",
        units: [{ type: "whole-file", id: "skill:ans", candidate: INSTRUCTION_SKILL }],
      },
    ],
  },
};

/**
 * 宿主 id → 观测账本里的 client_id。client_id 的产出规则在
 * `@anysearch-cli/store` 的 `mapMcpClientId`；这里只列已经对得上的宿主。
 * 测试用 claude-ai / codex-mcp-client 两条输入钉住已有映射；以后新增会写
 * clientId 的宿主时，这里要补一行，否则账本证据会悄悄变成「没认出这家」。
 */
export const HOST_CLIENT_IDS: Partial<Record<string, string>> = {
  claude: "claude_code",
  codex: "codex",
};

export function listHostIds(): string[] {
  return Object.keys(HOSTS);
}

/**
 * 注册表一行的硬约束：一行要么有写入单元、要么不进表；unit.id 行内（跨文件）唯一。
 * 坏在哪用一句人话回，null = 这一行能接线。
 * 调用方：runHostOperation、runHostStatus、runHostStatusLive、produceHost。
 *
 * Design: 这些入口进门前都退 1，不只靠数据集测试拦 — 没有
 * 写入单元的行会让 connect 落进幂等分支，把「根本没写」说成「无需改动」；重名
 * unit.id 会让接线操作日志的扁平 units 表互相覆盖冲突基线。
 * shortcut: 单元键现在只有 unit.id，所以要求行内唯一；要让同一个宿主在项目级和
 * 用户级复用同一个 id，得把 journal 的 units 键改成「文件 + unit.id」，那要走迁移。
 */
export function hostRegistryProblem(host: HostDef, env: NodeJS.ProcessEnv): string | null {
  // instruction 宿主在 verifyHost 里整层不跑探针，前提就是这里保证它只有一份
  // markdown 规则档；挂了 jsonc 的 MCP / 钩子单元会变成没人验证的坏配置。
  if (host.tier === "instruction") {
    if (host.files.length !== 1) {
      return `宿主 ${host.id} 这一行坏了：instruction 宿主只能落一份规则档，现在有 ${host.files.length} 份。这是本工具的数据错，不是你的配置问题。`;
    }
    const file = host.files[0];
    if (file.format !== "markdown") {
      return `宿主 ${host.id} 这一行坏了：instruction 宿主只能落 markdown 规则档，${fileLocation(file, env)} 是 ${file.format} 文件。这是本工具的数据错，不是你的配置问题。`;
    }
  }
  const seen = new Map<string, HostFileDef>();
  for (const file of host.files) {
    // 整文件目标只能有一个单元：两个整文件单元会先后写同一份文件，后一个
    // 悄悄盖掉前一个，写后验证必挂，基线还会记成两套。
    if (file.format === "markdown" && file.units.length !== 1) {
      return `宿主 ${host.id} 这一行坏了：${fileLocation(file, env)} 是整文件目标，却放了 ${file.units.length} 个单元。这个文件只能有一个整文件单元。这是本工具的数据错，不是你的配置问题。`;
    }
    for (const unit of file.units) {
      // 整文件单元和 markdown 是绑死的一对：错配会让计划说 add、写到一半才编辑失败，
      // 中层报「内部编辑失败」而不是数据错，中断记录还收不了尾。
      if ((file.format === "markdown") !== (unit.type === "whole-file")) {
        return `宿主 ${host.id} 这一行坏了：${fileLocation(file, env)} 是 ${file.format} 文件，却放了 ${unit.type} 单元。整文件单元只能放 markdown 文件，markdown 文件也只能放整文件单元。这是本工具的数据错，不是你的配置问题。`;
      }
      const first = seen.get(unit.id);
      if (first !== undefined) {
        const sameFile = first.scope === file.scope && first.relPath === file.relPath;
        const where = sameFile
          ? `${fileLocation(file, env)} 里出现了两次`
          : `${fileLocation(first, env)} 和 ${fileLocation(file, env)} 各有一份`;
        return `宿主 ${host.id} 这一行坏了：unit.id「${unit.id}」在 ${where}，写进接线操作日志会互相盖掉冲突基线。这是本工具的数据错，不是你的配置问题。`;
      }
      seen.set(unit.id, file);
    }
  }
  if (seen.size === 0) {
    return `宿主 ${host.id} 这一行没有可写单元（注册表坏了）：没法证明要写成什么样。这是本工具的数据错，不是你的配置问题。`;
  }
  return null;
}

/**
 * 这个宿主注册的 hook bin 名（不带参数）。只对 wired 宿主成立：instruction 宿主
 * 没有钩子，调用方要先按 tier 过滤（verifyHost 已经在门口拦了）。从 candidate 里
 * 已经写好的命令回读，不再单开一张 host → bin 的表；`ans-hook-session-start` 是
 * 会话启动钩子，不是会话层要喂的那条，跳过。
 */
export function hookCommandFor(host: string): string | undefined {
  if (!Object.hasOwn(HOSTS, host)) return undefined;
  const def = HOSTS[host];
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const match = /^(ans-hook-[a-z0-9-]+)/.exec(value);
      if (match) found.add(match[1]);
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value !== null && typeof value === "object") {
      Object.values(value).forEach(walk);
    }
  };
  for (const file of def.files) for (const unit of file.units) walk(unit.candidate);
  return [...found].find((command) => !command.endsWith("session-start"));
}

/** 宿主用户级配置根的环境变量值；空串和纯空白都按没设置处理。 */
function hostRootFromEnv(file: HostFileDef, env: NodeJS.ProcessEnv): string | undefined {
  if (!file.userRoot) return undefined;
  const value = env[file.userRoot.env]?.trim();
  return value ? value : undefined;
}

type HostUserRoot =
  | { ok: true; kind: "fallback"; name: string; fallback: string; label: string }
  | { ok: true; kind: "absolute"; name: string; value: string; label: string }
  | { ok: false; kind: "invalid"; name: string; value: string; label: string };

/** 用户级宿主的根只在这里解析一次：校验、写盘和显示都用它。 */
function parseHostUserRoot(file: HostFileDef, env: NodeJS.ProcessEnv): HostUserRoot | null {
  if (file.scope !== "user" || !file.userRoot) return null;
  const name = file.userRoot.env;
  const value = hostRootFromEnv(file, env);
  if (value === undefined) {
    return { ok: true, kind: "fallback", name, fallback: file.userRoot.fallback, label: `~/${file.userRoot.fallback}` };
  }
  const label = `$${name}`;
  return isAbsolute(value)
    ? { ok: true, kind: "absolute", name, value, label }
    : { ok: false, kind: "invalid", name, value, label };
}

function hostRootErrorMessage(name: string, value: string): string {
  return `${name} 得是绝对路径，现在是「${value}」；改一下再试`;
}

/** 宿主用户级根必须是绝对路径；相对路径不猜基准，直接当用法错。 */
export function hostRootProblem(host: HostDef, env: NodeJS.ProcessEnv): string | null {
  for (const file of host.files) {
    const root = parseHostUserRoot(file, env);
    if (root && !root.ok) {
      return `宿主 ${host.id} 的 ${hostRootErrorMessage(root.name, root.value)}`;
    }
  }
  return null;
}

/** 目标文件的绝对根：项目根、系统用户主目录，或宿主自己的用户级配置根。 */
function hostFileBase(
  file: HostFileDef,
  projectRoot: string,
  home: string,
  env: NodeJS.ProcessEnv,
): string {
  if (file.scope === "project") return projectRoot;
  const root = parseHostUserRoot(file, env);
  if (!root) return home;
  switch (root.kind) {
    case "fallback": return resolve(home, root.fallback);
    case "absolute": return resolve(root.value);
    case "invalid": throw new Error(hostRootErrorMessage(root.name, root.value));
  }
}

/** 目标文件的绝对路径：计划、journal 和中断查询共用同一份拼法。 */
export function hostFilePath(
  file: HostFileDef,
  projectRoot: string,
  home: string,
  env: NodeJS.ProcessEnv,
): string {
  return join(hostFileBase(file, projectRoot, home, env), file.relPath);
}

/** 一个文件的位置说法：项目级写相对路径，用户级根按环境变量或 fallback 显示。 */
function fileLocation(file: HostFileDef, env: NodeJS.ProcessEnv): string {
  if (file.scope === "project") return file.relPath;
  const root = parseHostUserRoot(file, env);
  return `${root?.label ?? "~"}/${file.relPath}`;
}

/**
 * Design: 宿主标题只存名字，位置说明从 scope + relPath 算一次 — 加一个宿主不用
 * 再手抄 help / preview / status 三处，也不会出现「标题里套一层、外面再套一层」。
 * 项目级直接写相对路径，用户级根有环境变量时显示 `$变量/相对路径`，否则显示
 * `~/fallback/相对路径`；同一级的多个文件用 ` + ` 连。
 */
export function hostLocation(host: HostDef, env: NodeJS.ProcessEnv): string {
  const parts: string[] = [];
  for (const scope of ["project", "user"] as const) {
    const paths = host.files.filter((file) => file.scope === scope).map((file) => fileLocation(file, env));
    if (paths.length > 0) {
      parts.push(`${scope === "project" ? "项目级" : "用户级"}：${paths.join(" + ")}`);
    }
  }
  return parts.join("；");
}

export function getHost(id: string): HostDef | undefined {
  return HOSTS[id];
}

// ---------------------------------------------------------------------------
// 安装层探测：PATH 上找得到本工具的 bin 吗（只找文件，不执行进程）
// ---------------------------------------------------------------------------

const EXE_SUFFIXES = ["", ".cmd", ".exe", ".bat", ".ps1"];
// PATH 分隔符：Windows 是分号，其余是冒号（Node 跨平台跑，status 两种都要对）。
const PATH_SEP = process.platform === "win32" ? ";" : ":";

/**
 * 在 PATH 里找 bin 文件（只做存在性检查，不执行）。找到 → true。
 * 用来回答「安装层：接线命令是不是当前完整安装提供的」，答不出就如实说未找到。
 * 路径分隔两种都试（Windows 接受正斜杠，POSIX 上反斜杠文件名不存在而已）。
 */
export function binOnPath(bin: string, pathEnv: string | undefined): boolean {
  if (!pathEnv) return false;
  for (const dir of pathEnv.split(PATH_SEP)) {
    if (!dir) continue;
    for (const suffix of EXE_SUFFIXES) {
      for (const sep of ["\\", "/"]) {
        try {
          accessSync(dir + sep + bin + suffix);
          return true;
        } catch {
          // 不存在就继续找。
        }
      }
    }
  }
  return false;
}
