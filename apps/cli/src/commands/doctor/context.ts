// doctor 四层共用的上下文。
//
// Design: 先只有 identity，后面每搬一层加一个字段。模块里不读环境、不算路径，
// 测试才能先改 HOME / PATH 再调命令。

import type { ProductIdentity } from "../../build-identity";

export interface DoctorContext {
  identity: ProductIdentity;
}
