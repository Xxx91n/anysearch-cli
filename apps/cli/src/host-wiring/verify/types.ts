import type { JournalCheck } from "../journal.js";

export type VerifyLayer = "process" | "session";
export type VerifyScope = "project" | "user";

/** 一层探针的原始结论；层号、耗时和 provenance 由 index 组装成 JournalCheck。 */
export interface ProbeOutcome {
  state: "ok" | "failed";
  detail: string;
  provenance?: string;
}

export type { JournalCheck };
