// doctor 四层共用的上下文。
//
// Design: 路径都在命令层算好再传进来；模块里不读环境、不在顶层算路径，
// 测试才能先改 HOME / PATH 再调命令，或者直接喂一个临时目录测某一层。
// 每搬一层只加它真正要用的字段，不加「以后可能用得上」的。

import type {
  CredentialFileContents,
  ResolvedSearchCredentials,
  SearchProviderId,
} from "@anysearch-cli/store";
import type { ProductIdentity } from "../../build-identity";
import type { VerifyHostResult } from "../../host-wiring/verify/index";
import type { HostWiringState } from "./host";
import type { PermissionFixResult } from "./repair";

/** 账本路径的两种事实：算出来的路径，或者算不出来时的原文原因。 */
export type DbPathState = { path: string } | { error: string };

export interface DoctorContext {
  identity: ProductIdentity;
  /** 项目根：项目级宿主配置、领域目录和接线记录都从这里算。 */
  cwd: string;
  /** 用户根（放 `.ans` 的那个目录）：用户级配置、凭据和换版记录从这里算。 */
  configHome: string;
  /** 命令层读好的那一份凭据；搜索、模型和凭据行共用，层里不再读文件。 */
  credentials: ResolvedSearchCredentials;
  /** 同一份凭据文件的原始结果：文件在不在、坏没坏，都从这里说。 */
  credentialFile: CredentialFileContents;
  /** 只有 --live 才联网。这个开关随上下文进层，层里不读 argv。 */
  live: boolean;
  /** 测试缝：把某家的探针指到本地假端点；原样透传到凭据段。 */
  endpoints?: Partial<Record<SearchProviderId, string>>;
  /** 环境变量来源：生产传 process.env，测试传一份干净的；层里不自己读。 */
  env: NodeJS.ProcessEnv;
  /** 观测账本的库路径；算不出来就带原文原因，宿主层和数据层共用这一份。 */
  db: DbPathState;
  /** --live 现跑的宿主验证结论，按 host id 分组；离线时没有这一项。 */
  verifyResults?: ReadonlyMap<string, VerifyHostResult>;
  /** --live 命令层已经算过的接线现状；宿主层复用，不重读配置和日志。 */
  hostStates?: ReadonlyMap<string, HostWiringState>;
  /** 命令层跑修复步骤的结果；没跑 --fix-permissions 就是空对象。 */
  repair: PermissionFixResult;
}
