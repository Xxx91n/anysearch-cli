// ans host：宿主接入/修复/移除命令。
// 选择哪些宿主、在哪个项目里接线，都由用户明确指定；工具只动选定目标。
// 接线写入和默认 status 不读密钥；status --live 按需读取用户凭据文件。

import { runHostOperation, runHostStatus, runHostStatusLive, type HostVerifyLevel } from "../host-wiring/run.js";
import { HOSTS, hostLocation, listHostIds } from "../host-wiring/hosts.js";
import { quoteForTargetShell, unsafeArgForShell } from "../install-layout.js";

/** ans --help 的宿主行：与 host 子命令同一份宿主清单，加宿主只改注册表。 */
export const HOST_HELP_LINE = `  host      接入/修复/移除宿主接线（${listHostIds().join("·")}；只动自家条目）`;

export interface HostCommandOptions {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  projectRoot?: string;
  /** 宿主目标路径和 help 位置说明用的环境；测试注入，不传用真实 env。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入；不传用真实用户根。 */
  home?: string;
}

function renderHelp(env: NodeJS.ProcessEnv): string {
  const hosts = Object.entries(HOSTS)
    .map(([id, host]) => `  ${id.padEnd(25)}${host.title}（${hostLocation(host, env)}）`)
    .join("\n");
  return `Usage: ans host <command> [host] [options]

Commands:
  list                     列出支持的宿主
  status [host]            看接线状态（安装/接线/宿主验证分层；默认不读密钥）
  preview <host>           等于 connect <host> --dry-run：只看会改什么，不动任何文件
  connect <host>           接入选定宿主（幂等；写前备份；写后验证）
  repair <host>            修复：续上中断的操作 / 补缺失 / 更新老条目
  remove <host>            移除本工具条目（只摘配置条目；资料/对话/账目/凭据不动）

Hosts:
${hosts}

Options:
  --project <dir>          项目目录（默认当前目录）
  --dry-run                只算会改什么、不写文件（connect / repair / remove 能带）
  --json                   输出一份 JSON 文档（connect / repair / remove / status / preview；list 不提供）
  --live                   只配 status：现跑进程层和会话层，会读取用户凭据文件
  --verify <level>         connect / repair 装完验证：config（只配置层）/ session（默认，加会话层）/ deep（再加进程层）
  --help, -h               Show this help

说明：配置写入不代表宿主已生效——信任、重启等待办见每条命令的输出。
--json 下 stdout 只有那一份文档，人话全走 stderr；用法错（退 2）和 --help 不产文档。
Exit codes: 0 做到了 / 本来就到位 / 预览没有阻塞 · 1 证明不了（冲突、读不出、写或验证失败、中断没收尾） · 2 用法错误
`;
}

/** --dry-run 只对写操作成立：status / list / preview 带它是用法错。 */
function rejectDryRun(command: string, err: (text: string) => void): number {
  err(`ans host: ${command} 不支持 --dry-run（只有 connect / repair / remove 能带；preview 本身就是 connect 的 dry-run）\n`);
  return 2;
}

function isVerifyLevel(value: string): value is HostVerifyLevel {
  return value === "config" || value === "session" || value === "deep";
}

function rejectVerify(command: string, err: (text: string) => void): number {
  err(`ans host: ${command} 不支持 --verify（只有 connect / repair 能带）\n`);
  return 2;
}

/** 分发 ans host 子命令。 */
export async function runHost(args: string[], opts: HostCommandOptions = {}): Promise<number> {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const env = opts.env ?? process.env;
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    // --json 下 stdout 只留给结果文档；帮助是例外，改走 stderr。
    (args.includes("--json") ? err : out)(renderHelp(env));
    return 0;
  }
  const [command, ...rest] = args;
  let projectRoot = opts.projectRoot;
  let dryRun = false;
  let json = false;
  let live = false;
  let verify: HostVerifyLevel | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--project") {
      // 带下标消费下一个参数（目录值本身别进 positional）。
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        err("ans host: --project 需要一个目录参数\n");
        return 2;
      }
      projectRoot = next;
      i++;
    } else if (arg.startsWith("--project=")) {
      projectRoot = arg.slice("--project=".length);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--live") {
      live = true;
    } else if (arg === "--verify" || arg.startsWith("--verify=")) {
      const value = arg === "--verify" ? rest[i + 1] : arg.slice("--verify=".length);
      if (value === undefined || value.startsWith("-") || !isVerifyLevel(value)) {
        err("ans host: --verify 需要 config / session / deep 之一\n");
        return 2;
      }
      verify = value;
      if (arg === "--verify") i++;
    } else if (arg.startsWith("-")) {
      err(`ans host: 不认识的参数 ${arg}\n${renderHelp(env)}`);
      return 2;
    } else {
      positional.push(arg);
    }
  }
  const argv = ["ans", "host", ...args];
  // cmd 会把 %VAR% 展开，加引号也拦不住；这种参数不给可复现的 command。
  const unsafeForReplay = argv.some(unsafeArgForShell);
  const merged = {
    stdout: out, stderr: err, projectRoot, home: opts.home, dryRun, json, env,
    ...(verify ? { verify } : {}),
    command: unsafeForReplay ? undefined : argv.map(quoteForTargetShell).join(" "),
  };
  const writeCommand = (op: "preview" | "connect" | "repair" | "remove"): number | Promise<number> => {
    if (positional.length !== 1) {
      err(`ans host: ${op} 需要且只需要一个宿主名\n${renderHelp(env)}`);
      return 2;
    }
    return runHostOperation(op, positional[0], merged).then((result) => result.code);
  };
  // 校验和分发共用这一份键：加命令只改这里，不会出现名单漏同步。
  const handlers: Record<string, () => number | Promise<number>> = {
    list: () => {
      out(`支持的宿主：${listHostIds().join("、")}\n`);
      out("说明：每个宿主的目标文件、格式和归属判定见 ans host preview 的输出。\n");
      return 0;
    },
    status: () => {
      if (positional.length > 1) { err("ans host: status 只接一个宿主名（或不传看全部）\n"); return 2; }
      const hosts = positional.length === 1 ? positional : listHostIds();
      return live
        ? runHostStatusLive(hosts, merged).then((result) => result.code)
        : runHostStatus(hosts, merged).code;
    },
    preview: () => writeCommand("preview"),
    connect: () => writeCommand("connect"),
    repair: () => writeCommand("repair"),
    remove: () => writeCommand("remove"),
  };
  // 不能直接 handlers[command]：constructor / toString 会顺着原型链命中。
  const handler = Object.hasOwn(handlers, command) ? handlers[command] : undefined;
  // 未知子命令不该被 --verify / --dry-run 的组合错误抢答。
  if (!handler) {
    err(`ans host: 不认识的子命令 ${command}\n${renderHelp(env)}`);
    return 2;
  }
  // --dry-run 只对写操作成立：这三个只读命令带它是用法错。
  if (dryRun && (command === "list" || command === "status" || command === "preview")) {
    return rejectDryRun(command, err);
  }
  if (live && command !== "status") {
    const hint = command === "connect" || command === "repair" ? "（connect / repair 请用 --verify）" : "";
    err(`ans host: --live 只支持 status${hint}\n`);
    return 2;
  }
  // list 的动作枚举里没有 list，也不提供 --json（用法错，退 2，不产文档）。
  if (json && command === "list") {
    err("ans host: list 不提供 --json（只有 connect / repair / remove / status / preview 能带）\n");
    return 2;
  }
  if (verify !== undefined && dryRun) {
    err("ans host: --verify 不能和 --dry-run 一起用（预览不跑探针；接线以后再用 connect / repair --verify 验）\n");
    return 2;
  }
  if (verify !== undefined && command !== "connect" && command !== "repair") {
    return rejectVerify(command, err);
  }
  return handler();
}
