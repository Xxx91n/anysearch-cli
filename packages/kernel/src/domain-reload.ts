// The live re-read of the Active Domain, at the two moments it decides
// something: the run boundary and one tool call.
//
// Pulled out of `PiAgentRuntime.runInternal()` (#973). The runtime still owns
// what a failed read means for the run it is in the middle of — a stop before
// the first controlled call, a blocked tool call — and this module owns the
// re-read itself, the once-per-runtime notice, and the "the TOML changed" epoch
// a later budget refresh waits for.
//
// Design: "unchanged" and "could not be read" are different answers (#306). A
// failed read means the declaration this run is supposed to obey cannot be
// confirmed, so the run stops before any controlled call instead of silently
// continuing on the last copy the process happens to hold. An undeclared domain
// whose TOML is simply gone is the legal fallback, not a fault — the runtime
// supplies that predicate so this module never grows a second copy of it.

import type { DomainReloadResult, DomainSchema } from "@anysearch-cli/store";
import type { ToolCallVerdict } from "./tool-admission";

export interface DomainProbeDeps {
  /** The live read; absent when the runtime has no domain file to re-read. */
  reload?: () => DomainReloadResult;
  /**
   * #306: an undeclared domain with a missing TOML is the legal fallback. Handed
   * in by the runtime so the run gate and the per-call gate cannot drift apart.
   */
  legalAbsence: (failure: { fault: "missing" | "broken" }) => boolean;
  /** Swap the config every later read sees. */
  apply: (schema: DomainSchema) => void;
  warn: (message: string) => void;
  /** Once-per-runtime flag for the absent-domain notice. */
  state: { warnedAbsent: boolean };
}

export type RunStartProbe =
  | {
    ok: true;
    /**
     * The caps this run would reserve under are out of date: the file changed
     * now, or a change was consumed mid-run by a tool call.
     */
    epochChanged: boolean;
  }
  | { ok: false; message: string };

export interface ToolCallProbe {
  /** A reload happened here; the next run boundary must refresh the ledger caps. */
  epochChanged: boolean;
  /** Present when the read failed and this call must not run. */
  verdict?: ToolCallVerdict;
}

/** One domain probe per runtime: the epoch and the notice outlive a single run. */
export class DomainProbe {
  /**
   * #188: a TOML change consumed mid-run by a tool call must still refresh the
   * ledger caps, but the next run's reloader sees no new file change. Keep the
   * detection until the next run boundary consumes it.
   */
  private epochPending = false;

  constructor(private readonly deps: DomainProbeDeps) {}

  /**
   * #188: read at the run boundary so a live TOML edit (budget raise,
   * output-reserve override) takes effect on the next run instead of waiting for
   * a process restart.
   */
  atRunStart(): RunStartProbe {
    const probe = this.readNow();
    if (probe?.kind === "failed") {
      if (!this.deps.legalAbsence(probe)) {
        return {
          ok: false,
          message: "领域配置读不出来，这次没跑：" + probe.reason +
            "。改回能读的 TOML 再试，或者用 ans domain 换一个领域。",
        };
      }
      if (!this.deps.state.warnedAbsent) {
        this.deps.state.warnedAbsent = true;
        this.deps.warn("[anysearch] 没指定领域，" + probe.reason + "，这次沿用上次读到的配置继续。\n");
      }
    }
    const epochChanged = probe?.kind === "reloaded" || this.epochPending;
    this.epochPending = false;
    return { ok: true, epochChanged };
  }

  /**
   * The per-call read: the allowlist this call would be checked against must
   * still be known, so a failed read blocks the call and ends the run.
   */
  atToolCall(): ToolCallProbe {
    const probe = this.readNow();
    if (probe?.kind === "reloaded") {
      this.epochPending = true;
      return { epochChanged: true };
    }
    if (probe?.kind === "failed" && !this.deps.legalAbsence(probe)) {
      return {
        epochChanged: false,
        verdict: {
          block: true,
          reason: "领域配置读不出来，先停手：" + probe.reason +
            "。改回能读的 TOML 再试，或者用 ans domain 换一个领域。",
          terminate: true,
        },
      };
    }
    return { epochChanged: false };
  }

  /**
   * One live read for both moments. A reload swaps the config every later read
   * sees; a failed read is returned for the caller to judge, because a legal
   * absence is not a fault.
   */
  private readNow(): DomainReloadResult | null {
    if (!this.deps.reload) return null;
    const result = this.deps.reload();
    if (result.kind === "reloaded") this.deps.apply(result.schema);
    return result;
  }
}
