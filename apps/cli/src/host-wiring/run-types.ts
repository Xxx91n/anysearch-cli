// Design: 命令契约单独住一个文件——调用方只需要参数和结果的形状，不需要
// 看见写盘、恢复或渲染。这里只放类型，不 import 任何 host-wiring 的运行模块，
// 免得拆分后互相成环。

import type { HostPlan } from "./plan.js";
import type { HostStatusReport } from "./report.js";
import type { RenameSeam } from "../fs-atomic.js";
import type { VerifyIo } from "./verify/index.js";

export interface HostRunOptions {
  stdout?: (text: string) => void;
  /** 用法错（未知宿主、目录不存在）走这里，不混进人话正文。 */
  stderr?: (text: string) => void;
  projectRoot?: string;
  home?: string;
  /** 能力层探测用的环境（测试注入；不传用真实 env）。 */
  env?: NodeJS.ProcessEnv;
  /** 只算会改什么：不写文件、不落日志（preview 恒为 true）。 */
  dryRun?: boolean;
  /** stdout 只出一份 JSON 文档；人话全走 stderr。 */
  json?: boolean;
  /** 实际调用的命令（含参数），只写进 JSON 的 command 字段。 */
  command?: string;
  /** 写盘的可注入点（测试用；不传时行为不变）。 */
  write?: HostWriteSeam;
  /** 装完验证层级；默认 session（配置层 + 会话层），deep 再加进程层。 */
  verify?: HostVerifyLevel;
  /** 探针注入（测试用）；false 关掉探针，只做配置层验证。 */
  verifyIo?: VerifyIo | false;
}

/** 写盘的可注入点：写临时文件、写前重读、rename 本身。 */
export interface HostWriteSeam {
  /** 替换写临时文件那一步（默认 writeFileSync）。注入的函数必须真的写到给定路径：
   *  后面的 chmod 和 rename 照旧作用在它上面，不写就会在 rename 处失败。 */
  writeFile?: (path: string, content: string) => void;
  /** 写前重读之前调用；测试在这里改盘，模拟计划算完后别人保存过文件。 */
  beforeWrite?: (absPath: string) => void;
  /** 透传 atomicRename 的重试接缝（默认走 atomicRename 的有界重试和 setRenameSeam）。 */
  rename?: Partial<RenameSeam>;
}

export type HostVerifyLevel = "config" | "session" | "deep";

export interface HostRunResult {
  code: number;
  plan?: HostPlan;
}

export interface HostStatusResult {
  code: number;
  /** 用法错（退 2）时没有报告：stdout 不产出文档。 */
  report?: HostStatusReport;
}
