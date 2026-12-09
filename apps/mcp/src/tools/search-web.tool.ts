// search_web tool: fast/index search via engine.retriever.
// thin wrapper: the report comes from kernel's assembler and both halves come
// from the retriever's one serializer.
// no console.* in MCP source — write to stderr explicitly.
// provider answers marked as provider-generated (verified:false at contract).

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { KernelJsonSchemas, KernelToolDescriptions, assembleSearchReport, envelopeArmLists, isDomainConstraintError, isTaskBudgetRejectedError, searchReportFallbacks, serializeSearchReport, type RunRecordPort, type SearchWebInput, type SessionPort } from "@anysearch-cli/kernel";
import { buildVerticalSpec } from "@anysearch-cli/retriever";
import { observeTool } from "./observation.js";
import type { ToolEngine } from "./engine-port.js";
import { requestSignal } from "./signal.js";
import { beginToolBudget, toolBudgetStop, toolDomainStop } from "./task-budget.js";
import { withMcpTask } from "../mcp-task.js";
import {
  allProvidersFailedText,
  isInterrupted,
  outcomeOf,
  toolError,
  toolFailure,
} from "./failure.js";

export function registerSearchWeb(server: McpServer, eng: ToolEngine): void {
  server.registerTool(
    "search_web",
    {
      description: KernelToolDescriptions.search_web,
      inputSchema: fromJsonSchema(KernelJsonSchemas.search_web),
    },
    async (args: unknown, ctx?: ServerContext) => {
      // #209: the SDK context signal covers stdio cancellation; the request
      // signal covers stateless HTTP response-stream closure. The engine
      // combines the winner with its per-provider controllers.
      const signal = requestSignal(ctx);
      // #304: one tool call is one task. Wrapped around the observation so the
      // task row is ended only after the observation write, same as ans_chat.
      return withMcpTask(eng, "search_web", () => observeTool(eng, "search_web", ctx, async (span) => {
        // maxResults is intentionally absent from the
        // public schema (additionalProperties:false) — exposing it is a feature
        // decision, not hygiene; the dead destructure is removed, engine
        // default (10) rules uniformly across surfaces.
        const { query, mode, verticalDomain, verticalSubDomain, verticalParams } = args as SearchWebInput;
        // args validated by AJV upstream (fromJsonSchema).
        // + /: guard +
        // assembly share buildVerticalSpec — the copy below is this surface's
        // rendering of the legislated missing-domain reason (byte-frozen).
        const built = buildVerticalSpec({ domain: verticalDomain, subDomain: verticalSubDomain, params: verticalParams });
        if (!built.ok) {
          return toolError("search_web", "verticalSubDomain/verticalParams require verticalDomain");
        }
        const vertical = built.vertical;
        // #304: this search bills its own task, never a session that happens to
        // be around. A declared [budget] that cannot be established stops here,
        // before any provider request.
        const budget = beginToolBudget(eng, "search_web");
        if ("stop" in budget) return budget.stop;
        try {
          const resolvedMode = mode ?? "fast";
          const envelope = await eng.retriever.search({
            query,
            mode: resolvedMode,
            ...(vertical ? { vertical } : {}),
            ...(budget.taskBudget ? { taskBudget: budget.taskBudget } : {}),
            span,
            signal,
          });

          // Arm lists first: outcomeOf reads metadata.outcome, so a host that
          // sent no metadata at all would get a TypeError about `outcome`
          // instead of the message naming the fields it has to write.
          const { failed: failedProviders } = envelopeArmLists(envelope.metadata, "search_web");
          // Only `failed` is an error: every queried arm died. The other four
          // verdicts are successes with their value named in the output; the
          // engine decides which, this surface never re-judges.
          const outcome = outcomeOf(envelope);
          if (outcome === "failed") {
            return toolFailure(allProvidersFailedText(
              "search_web",
              failedProviders,
              envelope.metadata?.providerErrorClasses,
              envelope.metadata?.providerErrorRetryAfterSeconds,
            ));
          }

          // Design: one report, one serializer. The text half and
          // structuredContent are two serializations of the same value; the
          // serializer's null placeholder table is the only allowed difference
          // (abstain, attribution, vertical), so neither half can grow a field
          // alone.
          const report = assembleSearchReport({
            envelope,
            // The envelope carries the generation and budget this fanout ran
            // with; these are the host's copies for one that omits them.
            // `research_web` has no per-round budget on its rounds, so its
            // top-level deadlineMs still comes from `reportedDeadlineMs`.
            fallbacks: searchReportFallbacks(eng),
            input: { query, mode: resolvedMode, vertical: vertical ?? null },
            interrupted: isInterrupted(outcome, signal),
            where: "search_web",
          });
          const summary = JSON.stringify(serializeSearchReport(report, "text"), null, 2);
          const structuredContent = serializeSearchReport(report, "structured");

          // Auto-index into session store (best-effort, fail-open).
          // #209: cancellation is not a completed search — no session write for
          // an aborted caller. The second check closes the window where the
          // signal aborts while the session row is being minted.
          if (!signal?.aborted) {
            try {
              const store: SessionPort & RunRecordPort = eng.store;
              const session = await store.createSession("mcp");
              if (!signal?.aborted) await store.saveResults(session.id, envelope.results);
            } catch (e) {
              // ponytail: auto-index is best-effort, don't block search response.
              process.stderr.write("search_web auto-index error: " + (e instanceof Error ? e.message : String(e)) + "\n");
            }
          }

          return {
            content: [{ type: "text" as const, text: summary }],
            structuredContent,
          };
        } catch (e) {
          // A refused reservation never reached a provider: report it as the
          // budget stop it is instead of an upstream error.
          if (isTaskBudgetRejectedError(e)) {
            return toolBudgetStop("search_web", "budget-rejected", e.message);
          }
          // #306: a declared Active Domain that cannot be read is refused by the
          // engine's own policy resolver. Name it as that stop, so a host does
          // not read it as an upstream failure and retry.
          if (isDomainConstraintError(e)) {
            return toolDomainStop("search_web", e.message);
          }
          return toolError("search_web", e instanceof Error ? e.message : String(e));
        }
      }));
    },
  );
}
