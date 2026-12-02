import type { HostFileDef } from "../hosts.js";
import type { CheckLayer, CheckState } from "../journal.js";

export type VerifyLayer = CheckLayer;
export type VerifyScope = HostFileDef["scope"];

/** 一层探针的原始结论；层号、耗时和 provenance 由 index 组装成 JournalCheck。 */
export interface ProbeOutcome {
  state: CheckState;
  detail: string;
  provenance?: string;
}
