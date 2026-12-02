// doctor 四层共用的上下文。
//
// Design: 上下文从 identity 起步，后面每搬一层才加一个字段。今天没人用的字段不
// 提前占位，否则测试得为一个还不存在的层造数据。这里也不在模块顶层算路径或读
// 环境：测试的顺序一直是「先改 HOME / PATH，再调命令」，顶层一算就把旧值定死了。

import type { ProductIdentity } from "../../build-identity";

export interface DoctorContext {
  identity: ProductIdentity;
}
