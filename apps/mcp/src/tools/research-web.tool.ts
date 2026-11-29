// research_web tool: deep multi-round search via engine.retriever.
// thin wrapper, engine result directly to MCP JSON.
// no console.* in MCP source — write to stderr explicitly.
// provider answers marked as provider-generated (verified:false at contract).
// attribution is always in the content JSON (null when it could not be computed) and
// only present in structuredContent when it was.

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { KernelJsonSchemas, KernelToolDescriptions, envelopeArmLists, isDomainConstraintError, isTaskBudgetRejectedError, reportedDeadlineMs, type CompositionResult, type EnvelopeArmLists } from "@anysearch-cli/kernel";
import { buildVerticalSpec, isPartialPool, pickUnseenUrlResults, type ProviderErrorClass } from "@anysearch-cli/retriever";
import { observeTool } from "./observation.js";
import { requestSignal } from "./signal.js";
import { beginToolBudget, toolBudgetStop, toolDomainStop } from "./task-budget.js";
import { withMcpTask } from "../mcp-task.js";
import {
  allProvidersFailedText,
  isInterrupted,
  outcomeOf,
  providerFailureMetadata,
  toolError,
  toolFailure,
} from "./failure.js";

export function registerResearchWeb(server: McpServer, eng: CompositionResult): void {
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
        const { question, depth, verticalDomain, verticalSubDomain, verticalParams } = args as { question: string; depth?: string; verticalDomain?: string; verticalSubDomain?: string; verticalParams?: Record<string, unknown> };
        // + /: shared
        // guard + assembly; error copy is this surface's rendering of the
        // legislated missing-domain reason (byte-frozen).
        const built = buildVerticalSpec({ domain: verticalDomain, subDomain: verticalSubDomain, params: verticalParams });
        if (!built.ok) {
          return toolError("research_web", "verticalSubDomain/verticalParams require verticalDomain");
        }
        const vertical = built.vertical;
        const d = depth ?? "deep";
        // #304: this call's own task budget. A declared [budget] that cannot be
        // established stops before the first round.
        const budget = beginToolBudget(eng, "research_web");
        if ("stop" in budget) return budget.stop;
        let allResults: any[] = [];
        let lastRoundSufficiency: Record<string, unknown> | undefined;
        // Arms asked and arms cut off, for the last completed round only:
        // unioning rounds would call an arm cancelled that answered later, and a
        // round cut short by the caller is `interrupted`'s story.
        let lastRoundQueried: string[] = [];
        let lastRoundCancelled: string[] = [];
        // The last COMPLETED round's table, same window as the arm lists below.
        // A round the caller aborted is dropped whole (the break above runs
        // before this assignment), so the table can still be an earlier round's.
        let lastRoundProviderElapsedMs: Record<string, number> = {};
        let lastEnvelope: any = null;
        // #715: the credential generation the last round actually used. It is
        // tracked separately from lastEnvelope because an earlier round can be
        // the last one whose arm lists were readable; credentials must follow
        // the last round, not that earlier envelope.
        let lastCredentialSources: unknown = null;
        let lastProviderBuildErrors: Record<string, string> = {};
        // Any completed round that was cut short means the merged pool is
        // missing results, even when the last round came back whole. The arm
        // list stays last-round only; this flag is the call-level fact.
        let partial = false;
        let rounds = 0;
        // Failure metadata is aggregated across rounds and exposed once on
        // the merged result — an arm that failed in any round counts, so this
        // set is a union while the arm lists below are last-round only. The two
        // answer different questions, and an arm can therefore appear in both:
        // it failed early and was cut off later. anyProviderAnswered pins "zero
        // results with at least one successful arm" as success, not outage.
        const failedProviders = new Set<string>();
        const providerErrorClasses: Record<string, ProviderErrorClass> = {};
        const providerErrorRetryAfterSeconds: Record<string, number> = {};
        let anyProviderAnswered = false;

        try {
          // brief = 1, standard = 2, deep = 3 — the model-facing schema promises
          // these round counts (KernelJsonSchemas.research_web).
          const maxRounds = d === "deep" ? 3 : d === "standard" ? 2 : 1;
          const seenUrls = new Set<string>();
          // Set when a round's envelope cannot be read for its arm lists: the
          // round's results are still merged, but its arm state is unknown.
          let armStateUnknown: { round: number; message: string } | null = null;
          for (let round = 0; round < maxRounds; round++) {
            const envelope = await eng.retriever.search({
              query: round === 0 ? question : question + " (round " + (round + 1) + ")",
              mode: "deep" as const,
              maxResults: 10,
              ...(vertical ? { vertical } : {}),
              ...(budget.taskBudget ? { taskBudget: budget.taskBudget } : {}),
              span,
              signal,
            });
            rounds++;
            // A custom RetrieverPort may omit these; fall back to the engine's
            // own record, which is the startup generation for such a host.
            lastCredentialSources = envelope.metadata?.credentialSources === undefined
              ? eng.credentialSources
              : envelope.metadata.credentialSources;
            lastProviderBuildErrors = envelope.metadata?.providerBuildErrors ?? eng.providerBuildErrors;
            // #209: a cancelled research call stops after the aborted round —
            // no further provider quota, no post-cancellation work.
            if (signal?.aborted) break;
            let arms: EnvelopeArmLists;
            try {
              arms = envelopeArmLists(envelope.metadata, "research_web round " + (round + 1));
            } catch (e) {
              // One round's arm lists are unreadable. Merge what that round did
              // return, stop spending, and let the response name the round: an
              // earlier round's paid results are not this round's to throw away.
              armStateUnknown = { round: round + 1, message: e instanceof Error ? e.message : String(e) };
              allResults = allResults.concat(pickUnseenUrlResults(seenUrls, envelope.results ?? []));
              break;
            }
            // Only a readable round may hand over its sufficiency, abstain and
            // attribution: read before the arm lists, a broken round would pair
            // its verdict with the round before it.
            lastRoundSufficiency = envelope.metadata?.sufficiency as unknown as Record<string, unknown> | undefined;
            lastEnvelope = envelope;
            const { queried: queriedProviders, cancelled: cancelledProviders, failed: roundFailed } = arms;
            // Overwritten every round: the last completed round wins, the same
            // round abstain and sufficiency describe.
            lastRoundQueried = queriedProviders;
            lastRoundCancelled = cancelledProviders;
            partial = partial || isPartialPool(cancelledProviders);
            lastRoundProviderElapsedMs = envelope.metadata?.providerElapsedMs ?? {};
            for (const id of roundFailed) failedProviders.add(id);
            Object.assign(providerErrorClasses, envelope.metadata?.providerErrorClasses ?? {});
            // Follows each arm's latest failure: overwrite when it gave a number,
            // drop when it failed again without one, keep the last otherwise
            // (providerErrorClasses above accumulates the same way).
            for (const id of roundFailed) {
              const wait = envelope.metadata?.providerErrorRetryAfterSeconds?.[id];
              if (wait !== undefined) providerErrorRetryAfterSeconds[id] = wait;
              else delete providerErrorRetryAfterSeconds[id];
            }
            if (queriedProviders.some((id) => !roundFailed.includes(id) && !cancelledProviders.includes(id))) {
              anyProviderAnswered = true;
            }

            // Rounds dedupe on the URL identity using the same rule as the engine.
            const newItems = pickUnseenUrlResults(seenUrls, envelope.results ?? []);
            allResults = allResults.concat(newItems);

            // Stop early when sufficiency verdict is "correct" (engine D5).
            if (envelope.metadata?.sufficiency?.verdict === "correct") break;
          }

          // An outage is the last completed round's every queried arm failing
          // with no arm answering in any round. `failedProviders` is a union
          // across rounds, so keying this on its length would make a mixed
          // failed+cancelled pool an outage; the last round's `failed` verdict
          // is the one that means "all of them".
          const failedProvidersList = [...failedProviders];
          // Nothing merged and the arm state is unknown: fail closed rather than
          // guess whether the pool was an outage. With results in hand the call
          // answers and names the round it could not read.
          if (armStateUnknown && allResults.length === 0) {
            return toolError("research_web", armStateUnknown.message + " — " + rounds + " round(s) completed with no results merged; failing closed instead of guessing the arm state");
          }
          const lastOutcome = lastEnvelope ? outcomeOf(lastEnvelope) : null;
          if (allResults.length === 0 && !anyProviderAnswered && lastOutcome === "failed") {
            return toolFailure(allProvidersFailedText("research_web", failedProvidersList, providerErrorClasses, providerErrorRetryAfterSeconds));
          }
          // Partial success: at least one arm answered in some round.
          // #715: build errors and credential labels travel with the last round
          // that actually ran, even when its arm lists were unreadable or the
          // caller aborted it.
          const providerFailures = providerFailureMetadata(lastProviderBuildErrors, failedProvidersList, providerErrorClasses, providerErrorRetryAfterSeconds);
          const credentialSources = lastCredentialSources ?? null;

          // Re-derive attribution over the MERGED result set so claim
          // evidence sourceKeys point into the same results array this tool returns.
          // (Last-round-only attribution indexes a per-round list the tool never returns.)
          let mergedAttribution: unknown = null;
          if (lastEnvelope?.attribution) {
            const { attachAttribution } = await import("@anysearch-cli/kernel");
            const merged = { ...lastEnvelope, results: allResults };
            mergedAttribution = attachAttribution(merged, {
              ...(eng.calibration ? { calibration: eng.calibration } : {}),
            });
          }
          const lastRound = allResults.slice(-10);
          // The last completed round's marker and arm state — the same round
          // sufficiency describes, never a union across rounds. An interrupted
          // round's envelope is not trusted, so a caller that aborts during the
          // first round leaves the verdict null.
          const lastAbstain = lastEnvelope?.metadata?.abstain ?? null;
          // This call's verdict. `failed` and `cancelled` both describe a round
          // that came back empty, and the docs table ties them to "nothing came
          // back" — a call holding merged results ended with an answer, whatever
          // the last round said. With nothing in hand, a dead last round is the
          // call's `empty` when an arm answered earlier. The dead and cut-off
          // arms still ride providersFailed / providersCancelled.
          let callOutcome = lastOutcome;
          if (allResults.length > 0) callOutcome = "answer";
          else if (lastOutcome === "failed") callOutcome = "empty";
          // Same one read as search_web: the text JSON and structuredContent carry
          // the same budget.
          const deadlineMs = reportedDeadlineMs(eng);
          const summary = JSON.stringify(
            {
              question,
              depth: d,
              rounds,
              totalResults: allResults.length,
              results: lastRound.slice(0, 10),
              citations: allResults.slice(0, 5).map((r: any) => ({ title: r.title, url: r.url, source: r.source })),
              // provider answers pass through unmodified.
              // Round-47 fix: stable output shape.
              ...(lastRoundSufficiency ? { sufficiency: lastRoundSufficiency } : {}),
              // attribution from last round (claim-level evidence linkage).
              ...(mergedAttribution ? { attribution: mergedAttribution } : { attribution: null }),
              // abstain marker when the domain gate emptied the pool.
              abstain: lastAbstain,
              // This call's verdict — see callOutcome above.
              outcome: callOutcome,
              // The last completed round's arm state, never a union.
              providersQueried: lastRoundQueried,
              providersCancelled: lastRoundCancelled,
              // Left out, not false, when the arm state is unknown: false would
              // tell the host the pool was complete, which is the one thing the
              // unreadable round did not say.
              ...(armStateUnknown ? {} : { partial }),
              deadlineMs,
              // Same round: what each answered arm said it took.
              providerElapsedMs: lastRoundProviderElapsedMs,
              // The round whose arm lists could not be read, when one was.
              ...(armStateUnknown ? { armStateUnknown } : {}),
              // Same record as structuredContent: some hosts read only this text half.
              credentialSources,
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
            // last completed round, or a caller abort. Earlier-round cut-off
            // arms do not carry over.
            ...(isInterrupted(callOutcome, signal) ? { interrupted: true } : {}),
            ...(lastRoundSufficiency ? { sufficiency: lastRoundSufficiency } : {}),
            ...(mergedAttribution ? { attribution: mergedAttribution } : {}),
            ...(lastAbstain ? { abstain: lastAbstain } : {}),
            // Always present, null included: a host should not have to tell
            // "no round finished" from "this build forgot the field".
            outcome: callOutcome,
            ...(providerFailures ?? {}),
            // The same arm fields the content JSON carries.
            providersQueried: lastRoundQueried,
            providersCancelled: lastRoundCancelled,
            // Absent only when the arm state is unknown (see partial above);
            // deadlineMs is the per-round budget, so a multi-round call can wait
            // up to rounds times that long.
            ...(armStateUnknown ? {} : { partial }),
            deadlineMs,
            providerElapsedMs: lastRoundProviderElapsedMs,
            ...(armStateUnknown ? { armStateUnknown } : {}),
            // 最后一轮用的那一代凭据记录，原样透出；没接凭据时是 null。
            credentialSources,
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
              e.message + " (" + rounds + " round(s) settled before the stop)",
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
