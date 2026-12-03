// doctor 四层共用的上下文。
//
// Design: 路径都在命令层算好再传进来；模块里不读环境、不在顶层算路径，
// 测试才能先改 HOME / PATH 再调命令，或者直接喂一个临时目录测某一层。
// 每搬一层只加它真正要用的字段，不加「以后可能用得上」的。

import type { ProductIdentity } from "../../build-identity";

export interface DoctorContext {
  identity: ProductIdentity;
  /** 项目根：项目级宿主配置、领域目录和接线记录都从这里算。 */
  cwd: string;
  /** 用户根（放 `.ans` 的那个目录）：用户级配置、凭据和换版记录从这里算。 */
  configHome: string;
}
