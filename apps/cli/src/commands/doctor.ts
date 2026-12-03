// ans doctor：分层诊断。四层：安装 / 能力 / 宿主 / 数据。
//
// 每条结果只说四种状态：ready、unconfigured、unchecked、failed。每层分开写，
// 免得一个没配的 key 把整台机器说成坏的，也免得“没查”被当成“没问题”。
// 每条还标 offline 或 live：离线检查只证明本机文件/解析/构造器没问题，不证明
// 联网、模型、宿主真的能用。真实能力要在 live 里单独跑，doctor 不替它打包票。
//
// --live 是唯一联网的开关：只打有 key 的那几家信息源的免费面，没配 key 的源跳过不探；
// 不跑真搜索、不花额度；模型不验。

import { resolveSearchCredentials } from "@anysearch-cli/store";
import { readUserCredentials, resolveConfigHome } from "../config-llm";
import { DiagReport } from "../diagnostics";
import { installedProduct } from "../build-identity";
import type { DoctorContext } from "./doctor/context";
import type { PermissionFixResult } from "./doctor/repair";
import { produceCapability } from "./doctor/capability";
import { produceData } from "./doctor/data";
import { produceHost } from "./doctor/host";
import { produceInstall } from "./doctor/install";
import { collectLayers, type DoctorLayer } from "./doctor/layers";
import { runPermissionFix } from "./doctor/repair";
import { PKG_VERSION } from "../version";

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
  endpoints?: DoctorContext["endpoints"];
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

  // 修复先跑：它写权限记录，数据层随后读这份记录。失败照旧走 stderr：--json 的第一行必须是 JSON。
  const repair: PermissionFixResult = fixPermissions ? runPermissionFix({ env: process.env }) : {};

  const report = new DiagReport("ans", PKG_VERSION);
  const cwd = process.cwd();
  // 一份家目录走到底：凭据、配置、宿主接线都从同一个根算，别一半读到临时家目录。
  const configHome = resolveConfigHome();
  const identity = installedProduct();
  // Design: 凭据、cwd、configHome 只算一次，四层共用。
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
    repair,
  };

  // Design: 顺序就是输出顺序：安装 → 能力 → 宿主 → 数据；每层各包 try，一层崩了只丢这一层。
  const layers: DoctorLayer<DoctorContext>[] = [
    { layer: "install", crashName: "安装层检查", produce: produceInstall },
    { layer: "capability", crashName: "能力层检查", produce: produceCapability },
    { layer: "host", crashName: "宿主层检查", produce: produceHost },
    { layer: "data", crashName: "数据层检查", produce: produceData },
  ];
  for (const entry of await collectLayers(layers, ctx)) report.add(entry);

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
