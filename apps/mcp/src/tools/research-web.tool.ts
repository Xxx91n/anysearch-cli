// research_web tool: deep multi-round search via engine.retriever.
// The round loop lives in kernel's runResearchRounds; this file keeps the
// argument check, the budget gate, the task/observation wrapper, the rendering
// and the error channels. #864: the loop's next-question callback is built here
// from the host's own model config (./research-next-query.ts) — kernel owns the
// prompt and the parse, the host owns the session.
// Provider answers are marked provider-generated
// (verified:false at contract). Attribution is always in the content JSON
// (null when it could not be computed) and only present in structuredContent
// when it was.

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { KernelJsonSchemas, KernelToolDescriptions, isDomainConstraintError, isTaskBudgetRejectedError, reportedDeadlineMs, runResearchRounds, type CompositionResult, type NextResearchQuery, type ResearchDepth } from "@anysearch-cli/kernel";
import { buildVerticalSpec } from "@anysearch-cli/retriever";
import type { McpToolState } from "../tool-state.js";
import { hostSnapshot } from "./host-snapshot.js";
import { observeTool } from "./observation.js";
import { createResearchNextQuerySource } from "./research-next-query.js";
import { requestSignal } from "./signal.js";
import { beginToolBudget, toolBudgetStop, toolDomainStop } from "./task-budget.js";
import { withMcpTask } from "../mcp-task.js";
import {
  allProvidersFailedText,
  isInterrupted,
  providerFailureMetadata,
  toolError,
  toolFailure,
} from "./failure.js";

export function registerResearchWeb(
  server: McpServer,
  eng: CompositionResult,
  // #864: the next-question session is built from the same process-level state
  // ans_chat reads its config through. Required, not defaulted: a caller that
  // forgets it would resolve the operator's real `ANS_LLM_*` / TOML config, and
  // a test would silently start paying for rounds.
  state: McpToolState,
): void {
  server.registerTool(
    "research_web",
    {
      description: KernelToolDescriptions.research_web,
      inputSchema: fromJsonSchema(KernelJsonSchemas.research_web),
    },
    async (args: unknown, ctx?: ServerContext) => {
      // #209: same seam as search_web — SDK context signal (stdio) or the
      // HTTP request signal (stateless response-stream closure).
      const signal = requestSignal(ctx);
      // #304: one tool call is one task; every research round below draws from
      // that task's single budget.
      return withMcpTask(eng, "research_web", () => observeTool(eng, "research_web", ctx, async (span) => {
        const { question, depth, verticalDomain, verticalSubDomain, verticalParams } = args as { question: string; depth?: ResearchDepth; verticalDomain?: string; verticalSubDomain?: string; verticalParams?: Record<string, unknown> };
        // + /: shared
        // guard + assembly; error copy is this surface's rendering of the
        // legislated missing-domain reason (byte-frozen).
        const built = buildVerticalSpec({ domain: verticalDomain, subDomain: verticalSubDomain, params: verticalParams });
        if (!built.ok) {
          return toolError("research_web", "verticalSubDomain/verticalParams require verticalDomain");
        }
        const vertical = built.vertical;
        const d: ResearchDepth = depth ?? "deep";
        // #304: this call's own task budget. A declared [budget] that cannot be
        // established stops before the first round.
        const budget = beginToolBudget(eng, "research_web");
        if ("stop" in budget) return budget.stop;
        // Mirrors the settled-round count for the budget-stop message below.
        const progress = { rounds: 0 };
        // #864: the next question comes from this host's own model (the same
        // ANS_LLM_* / TOML config ans_chat reads), resolved once per call and
        // only when a round actually needs it — a brief call, or one that stops
        // for a full pool, never reads the config at all. No model means the
        // source answers null and the loop stops after round 1.
        const host = hostSnapshot(eng);
        let nextQuerySource: Promise<NextResearchQuery | null> | undefined;
        const nextQuery: NextResearchQuery = async (round) => {
          nextQuerySource ??= createResearchNextQuerySource(state, host);
          const source = await nextQuerySource;
          return source ? source(round) : null;
        };
        try {
          const merged = await runResearchRounds({
            question,
            depth: d,
            ...(vertical ? { vertical } : {}),
            taskBudget: budget.taskBudget,
            span,
            signal,
            engine: eng,
            nextQuery,
            progress,
          });
          // Nothing merged and the arm state is unknown: fail closed rather than
          // guess whether the pool was an outage. With results in hand the call
          // answers and names the round it could not read.
          if (merged.armStateUnknown && merged.totalResults === 0) {
            return toolError("research_web", merged.armStateUnknown.message + " — " + merged.roundsStarted + " round(s) completed with no results merged; failing closed instead of guessing the arm state");
          }
          if (merged.totalResults === 0 && !merged.anyProviderAnswered && merged.lastRoundOutcome === "failed") {
            return toolFailure(allProvidersFailedText("research_web", merged.failedProviders, merged.providerErrorClasses, merged.providerErrorRetryAfterSeconds));
          }
          // Partial success: at least one arm answered in some round.
          // Build errors and credential labels travel with the last round
          // that actually ran, even when its arm lists were unreadable or the
          // caller aborted it.
          const providerFailures = providerFailureMetadata(merged.failedProviders, merged.providerBuildErrors, merged.providerErrorClasses, merged.providerErrorRetryAfterSeconds);

          const mergedAttribution = merged.attribution;
          // These all come from the merged call; the loop owns the display
          // windows, the verdict and attribution, this file only renders them.
          const lastAbstain = merged.lastRoundAbstain;
          const callOutcome = merged.outcome;
          // Same one read as search_web: the text JSON and structuredContent carry
          // the same budget.
          const deadlineMs = reportedDeadlineMs(eng);
          const summary = JSON.stringify(
            {
              question,
              depth: d,
              // Rounds that actually ran, including a cancelled or unreadable
              // one; `rounds` describes only the rounds whose arm lists were read.
              roundsStarted: merged.roundsStarted,
              rounds: merged.roundReports,
              totalResults: merged.totalResults,
              results: merged.results,
              citations: merged.citations,
              // provider answers pass through unmodified.
              // Round-47 fix: stable output shape.
              ...(merged.lastRoundSufficiency ? { sufficiency: merged.lastRoundSufficiency } : {}),
              // attribution re-derived over the returned page (claim-level
              // evidence linkage into `results`).
              ...(mergedAttribution ? { attribution: mergedAttribution } : { attribution: null }),
              // abstain marker when the domain gate emptied the pool.
              abstain: lastAbstain,
              // This call's verdict.
              outcome: callOutcome,
              // The last readable round's arm state, never a union.
              providersQueried: merged.providersQueried,
              providersCancelled: merged.providersCancelled,
              // Left out, not false, when the arm state is unknown: false would
              // tell the host the pool was complete, which is the one thing the
              // unreadable round did not say.
              ...(merged.armStateUnknown ? {} : { partial: merged.partial }),
              deadlineMs,
              // Same round: what each answered arm said it took.
              providerElapsedMs: merged.providerElapsedMs,
              // The round whose arm lists could not be read, when one was.
              ...(merged.armStateUnknown ? { armStateUnknown: merged.armStateUnknown } : {}),
              // Same record as structuredContent: some hosts read only this text half.
              credentialSources: merged.credentialSources,
              // resolved vertical routing (query-level spec, applied to every round).
              vertical: vertical ?? null,
              // Partial-failure metadata rides the successful result.
              ...(providerFailures ?? {}),
            },
            null,
            2,
          );

          // 拒答标记放在 structuredContent.abstain，isError 仍为 false。成功
          // 结果一定带 structuredContent：outcome、credentialSources、
          // providersQueried、providersCancelled、deadlineMs、providerElapsedMs
          // 恒有值；partial 在臂状态未知时有意缺席，其余字段有值时才加。
          const structuredContent = {
            // interrupted follows only the call verdict (`callOutcome`): the
            // last readable round, or a caller abort. Earlier-round cut-off
            // arms do not carry over.
            ...(isInterrupted(callOutcome, signal) ? { interrupted: true } : {}),
            ...(merged.lastRoundSufficiency ? { sufficiency: merged.lastRoundSufficiency } : {}),
            ...(mergedAttribution ? { attribution: mergedAttribution } : {}),
            ...(lastAbstain ? { abstain: lastAbstain } : {}),
            // Always present, null included: a host should not have to tell
            // "no round finished" from "this build forgot the field".
            outcome: callOutcome,
            ...(providerFailures ?? {}),
            // The same arm fields the content JSON carries.
            providersQueried: merged.providersQueried,
            providersCancelled: merged.providersCancelled,
            // Absent only when the arm state is unknown (see partial above);
            // deadlineMs is the per-round budget, so a multi-round call can wait
            // up to rounds times that long.
            ...(merged.armStateUnknown ? {} : { partial: merged.partial }),
            deadlineMs,
            providerElapsedMs: merged.providerElapsedMs,
            ...(merged.armStateUnknown ? { armStateUnknown: merged.armStateUnknown } : {}),
            // 最后一轮用的那一代凭据记录，原样透出；没接凭据时是 null。
            credentialSources: merged.credentialSources,
            // Both halves share the same array, so the field cannot say one
            // thing in text and another in structured content.
            rounds: merged.roundReports,
            roundsStarted: merged.roundsStarted,
          };
          return {
            content: [{ type: "text" as const, text: summary }],
            structuredContent,
          };
        } catch (e) {
          // A refused reservation never reached a provider. Earlier rounds, if
          // any, already settled on the same task row — say how many, so the
          // answer does not read like a run that never started.
          if (isTaskBudgetRejectedError(e)) {
            return toolBudgetStop(
              "research_web",
              "budget-rejected",
              e.message + " (" + progress.rounds + " round(s) settled before the stop)",
            );
          }
          // #306: the domain constraint is re-read per round, so it can break
          // between rounds; name that stop instead of an upstream failure.
          if (isDomainConstraintError(e)) {
            return toolDomainStop("research_web", e.message);
          }
          return toolError("research_web", e instanceof Error ? e.message : String(e));
        }
      }));
    },
  );
}
