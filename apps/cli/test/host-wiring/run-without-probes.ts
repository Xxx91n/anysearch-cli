// 接线测试只关心磁盘字节和 journal，不跑真探针（会起子进程、读账本）。
// 统一从这里拿 runHostOperation，省得每个调用点都记得传 verifyIo: false。
export { runHostStatus } from "../../src/host-wiring/run.js";
import {
  runHostOperation as runReal,
  type HostRunOptions,
  type HostRunResult,
} from "../../src/host-wiring/run.js";
import type { HostOp } from "../../src/host-wiring/journal.js";

export function runHostOperation(
  op: HostOp | "preview",
  hostId: string,
  opts: HostRunOptions = {},
): Promise<HostRunResult> {
  return runReal(op, hostId, { verifyIo: false, ...opts });
}
