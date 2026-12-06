// One loader for the pi-coding-agent ESM entry.
//
// Loading it costs several seconds of module evaluation, and every command that
// never starts a run — `ans --help`, `ans auth`, `ans skill list`, ... — must
// not pay that. Both users of the package (the agent run and the memory
// pipeline's summarizer) therefore go through this single memoised loader
// instead of a static import, which the bundler would otherwise inline into the
// CLI/MCP startup chunk (#258).
import type * as PiCodingAgentModule from "@earendil-works/pi-coding-agent";
import { PI_SESSION_FORMAT_VERSION } from "./pi-session-record";

type PiCodingAgent = typeof PiCodingAgentModule;

/**
 * Members anysearch calls on the SDK. The package's own `.d.ts` catches a
 * missing member at compile time, but a hand-built or partially copied
 * node_modules can ship declarations that its JS does not implement. The
 * first-load runtime check is deliberate, and the real-SDK test runs this list
 * against the installed package.
 */
const REQUIRED_SDK_FUNCTIONS = [
  "createAgentSession",
  "ModelRuntime.create",
  "SettingsManager.inMemory",
  "DefaultResourceLoader",
  "generateSummaryWithUsage",
  "SessionManager.open",
  "SessionManager.create",
  "SessionManager.inMemory",
  "SessionManager.prototype.getSessionFile",
  "SessionManager.prototype.getHeader",
  "SessionManager.prototype.getBranch",
  "SessionManager.prototype.getLeafEntry",
  "SessionManager.prototype.appendMessage",
  "SessionManager.prototype.appendCustomEntry",
  "SessionManager.prototype.appendCustomMessageEntry",
] as const;

function memberAt(root: unknown, path: string): unknown {
  let value: unknown = root;
  for (const part of path.split(".")) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

/**
 * Refuse an SDK whose session format or required methods do not match this
 * build. Exported so both mismatch sentences have a test that does not need a
 * broken install.
 */
export function assertPiSdkCompatibility(sdk: unknown): void {
  const candidate = sdk as Record<string, unknown> | null | undefined;
  const version = candidate?.CURRENT_SESSION_VERSION;
  if (version !== PI_SESSION_FORMAT_VERSION) {
    throw new Error("程序与 PI 依赖版本不匹配：会话格式版本是 " + String(version) +
      "，本程序按 " + PI_SESSION_FORMAT_VERSION + " 读写。");
  }
  for (const name of REQUIRED_SDK_FUNCTIONS) {
    if (typeof memberAt(sdk, name) !== "function") {
      throw new Error("程序与 PI 依赖版本不匹配：缺少 " + name + "。");
    }
  }
}

/**
 * The official summarizer's parameter list, named once in the one allowlisted
 * file that owns PI. PI's signature (1.5.1) is:
 *   0 messages · 1 model · 2 reserveTokens · 3 apiKey · 4 headers · 5 signal
 *   6 customInstructions · 7 previousSummary · 8 thinkingLevel · 9 streamFn
 *   10 env · 11 retry · 12 callbacks · 13 sessionId
 * A PI signature change still lands here, not in every consumer.
 */
export type PiSummaryModel = Parameters<PiCodingAgent["generateSummaryWithUsage"]>[1];
export type PiSummaryStreamFn = Parameters<PiCodingAgent["generateSummaryWithUsage"]>[9];

let loadPromise: Promise<PiCodingAgent> | null = null;

export async function loadPiCodingAgent(): Promise<PiCodingAgent> {
  // Memoised per process, so a long-lived MCP host loads it once. A failed load
  // is not cached: a transient fault must be retryable. The compatibility check
  // runs before the value is memoised, so a mismatched install fails the same
  // clear way on every attempt instead of being remembered as "loaded".
  if (!loadPromise) {
    loadPromise = import("@earendil-works/pi-coding-agent")
      .then((sdk) => {
        assertPiSdkCompatibility(sdk);
        return sdk;
      })
      .catch((e) => {
        loadPromise = null;
        throw e;
      });
  }
  return loadPromise;
}
