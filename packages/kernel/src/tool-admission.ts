// The trust decision for ONE tool call: may the model run it, and if not, why.
//
// This is the half of `pi.on("tool_call")` that never touches PI: saturation,
// the fetch short-circuit, the live URL policy, and the deny → user-text →
// human → HITL path. The runtime builds one admission per run because
// saturation and fetch registration are per-run facts; the env-warning flag is
// handed in so it keeps its once-per-runtime meaning.
//
// Design: deny is collected across EVERY host before any ask or user-label
// shortcut. Stopping at the first host that needs a question would let a
// denied site ride behind it.

import { ENV_ALLOW_OVERRIDE, ENV_URL_ALLOWLIST, type UrlPolicy } from "@anysearch-cli/store";
import { decideHost, hostCandidates } from "@anysearch-cli/retriever/url-decision";
import { BUILTIN_FETCH_TOOL } from "./fetch-tool";

/** Name of the kernel's built-in retrieval tool (createSearchTool). */
export const BUILTIN_SEARCH_TOOL = "search";

/** What PI does with a blocked call: stop this call, or stop the whole run. */
export interface ToolCallVerdict {
  block: true;
  reason: string;
  terminate?: true;
}

export interface ToolAdmissionRequest {
  /** The call's arguments; the generic URL scan reads their JSON form. */
  input: unknown;
  toolName?: string;
  /** The user's own text for this turn; a URL it names is its own permission. */
  userText: string;
  /** PI's current abort signal, handed to the human adapter. */
  signal?: AbortSignal;
}

/** The row `ans hitl review` reads back after a headless denial. */
export interface BlockedUrlRecord {
  url: string;
  host: string;
  toolName: string;
  reason: string;
}

export interface ToolAdmissionDeps {
  /** Read on every call: a domain reload swaps the config the policy comes from. */
  readPolicy: () => UrlPolicy;
  fetchRegistered: boolean;
  /** The run's search budget: calls and the no-new-result streak. */
  saturation: { exhausted(): boolean; reason(): string };
  /** Omitted means the host cannot ask; ask-required hosts go to HITL instead. */
  ask?: (url: string, signal?: AbortSignal) => Promise<"yes" | "no" | "cannot-ask">;
  enqueue: (record: BlockedUrlRecord) => void;
  warn: (message: string) => void;
  /** Shared across runs: the env-override notice is printed once per runtime. */
  state: { envWarned: boolean };
  /**
   * The live domain re-read. Runs after the saturation stop and before the
   * trust decision, so a broken config still stops the run first; a reload
   * swaps `opts.domain.config`, and this admission then reads the new policy.
   */
  probeDomain?: () => ToolCallVerdict | undefined;
}

/**
 * One admission function per run. The caller hands it only the call
 * (`input`, `toolName`, `userText`, `signal`) and gets `undefined` to let the
 * call through, or a verdict that blocks it.
 */
export function createToolAdmission(
  deps: ToolAdmissionDeps,
): (request: ToolAdmissionRequest) => Promise<ToolCallVerdict | undefined> {
  return async (request) => {
    // saturation stop — block further searches, let the model answer.
    if (request.toolName === BUILTIN_SEARCH_TOOL && deps.saturation.exhausted()) {
      return { block: true, reason: deps.saturation.reason() };
    }
    const probeVerdict = deps.probeDomain?.();
    if (probeVerdict) return probeVerdict;
    // The built-in fetch admits each handle itself, including m: handles that
    // the generic URL scan cannot parse.
    if (request.toolName === BUILTIN_FETCH_TOOL && deps.fetchRegistered) return undefined;
    const policy = deps.readPolicy();
    if (policy.envHostsIgnored && !deps.state.envWarned) {
      deps.state.envWarned = true;
      deps.warn("[anysearch] " + ENV_URL_ALLOWLIST + " ignored; set " + ENV_ALLOW_OVERRIDE + "=1 to opt in\n");
    }
    const candidates = hostCandidates(JSON.stringify(request.input ?? {}));
    const denied = candidates.find((candidate) => decideHost(candidate.host, policy) === "deny");
    if (denied) {
      return { block: true, reason: "URL rejected by trust boundary: " + denied.raw, terminate: true };
    }
    for (const candidate of candidates) {
      if (decideHost(candidate.host, policy) !== "ask") continue;
      // The user wrote this host themselves; their own text is the permission.
      if (request.userText.includes(candidate.raw)) continue;
      // A cancelled run must not queue a URL the user never reviewed: Ctrl-C
      // during the prompt reaches the adapter as cannot-ask, which is not a
      // denial and must not leave a `hitl.pending` row behind.
      if (request.signal?.aborted) {
        return { block: true, reason: "URL confirmation cancelled: " + candidate.raw, terminate: true };
      }
      if (deps.ask && (await deps.ask(candidate.raw, request.signal)) === "yes") continue;
      if (request.signal?.aborted) {
        return { block: true, reason: "URL confirmation cancelled: " + candidate.raw, terminate: true };
      }
      deps.enqueue({
        url: candidate.raw,
        host: candidate.host,
        toolName: String(request.toolName ?? "unknown"),
        reason: "retrieved-derived URL blocked pending human review",
      });
      return {
        block: true,
        reason: "Blocked retrieved-derived URL " + candidate.raw + " (queued for `ans hitl review`)",
        terminate: true,
      };
    }
    return undefined;
  };
}

export interface FetchRegistrationState {
  registered: boolean;
  allowed: boolean;
  collision: boolean;
}

/**
 * Decide whether the built-in fetch tool reaches the model, and name the one
 * reason it did not. `registered` already carries the store/session/provider
 * requirements; the warnings explain which requirement was missing.
 */
export function resolveFetchRegistration(input: {
  state: FetchRegistrationState;
  hasProviders: boolean;
  warn: (key: string, message: string) => void;
}): boolean {
  const { registered, allowed, collision } = input.state;
  if (!registered) {
    if (input.hasProviders) {
      if (!allowed) {
        input.warn("fetch:domain",
          "[anysearch] fetch tool NOT registered: domain tool policy excludes fetch (toolWhitelist / toolRequires)\n");
      } else if (collision) {
        input.warn("fetch:collision",
          "[anysearch] host tool named \"fetch\" wins; the internal fetch tool is not registered\n");
      } else {
        input.warn("fetch:wiring",
          "[anysearch] fetch tool NOT registered: a page-writing store and sessionId are required " +
          "(savePage / saveFetchTickets / hasFetchTicket / searchRowForFetch)\n");
      }
    }
    if (allowed && !input.hasProviders) {
      input.warn("fetch:source", "[anysearch] fetch tool NOT registered: no usable page-read provider (none enabled, or construction failed — see the fetch provider line on stderr)\n");
    }
  }
  return registered;
}
