// The first-load check against the installed PI SDK (#912).
//
// The format constant and the entry map are copied so a command that never
// opens a session does not pay PI's module evaluation. That copy is only safe
// if the first real load compares it with the installed package and refuses a
// mismatch in one clear sentence. These cases pin both sides: the real SDK
// passes, and a fake one with a different version or a missing method reports
// the dependency mismatch instead of failing later inside a run.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPiSdkCompatibility, loadPiCodingAgent } from "../src/pi-sdk";
import { PI_SESSION_FORMAT_VERSION } from "../src/pi-session-record";

function messageOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

test("the installed SDK satisfies the first-load contract", async () => {
  const sdk = await loadPiCodingAgent();
  assert.equal(sdk.CURRENT_SESSION_VERSION, PI_SESSION_FORMAT_VERSION);
  assert.doesNotThrow(() => assertPiSdkCompatibility(sdk));
});

test("a cached load is re-checked for the next purpose", async () => {
  const summarySdk = await loadPiCodingAgent("summary");
  assert.equal(summarySdk.CURRENT_SESSION_VERSION, PI_SESSION_FORMAT_VERSION);
  const agentSdk = await loadPiCodingAgent("agent");
  assert.equal(agentSdk, summarySdk, "the second purpose reuses the cached module");
});

test("a format version mismatch is reported as a dependency mismatch", () => {
  const newer = messageOf(() => assertPiSdkCompatibility({
    CURRENT_SESSION_VERSION: PI_SESSION_FORMAT_VERSION + 1,
  }));
  assert.match(newer, /程序与 PI 依赖版本不匹配/);
  assert.match(newer, new RegExp("会话格式版本是 " + (PI_SESSION_FORMAT_VERSION + 1)));
  assert.match(newer, new RegExp("本程序按 " + PI_SESSION_FORMAT_VERSION + " 读写"));

  const missing = messageOf(() => assertPiSdkCompatibility({}));
  assert.match(missing, /程序与 PI 依赖版本不匹配/);
  assert.match(missing, /会话格式版本是 undefined/);
});

test("a missing required method names that method", () => {
  const message = messageOf(() => assertPiSdkCompatibility({
    CURRENT_SESSION_VERSION: PI_SESSION_FORMAT_VERSION,
  }));
  assert.match(message, /程序与 PI 依赖版本不匹配/);
  assert.match(message, /缺少 createAgentSession/);
});

test("the summary path only requires the summarizer", () => {
  const onlySummary = {
    CURRENT_SESSION_VERSION: PI_SESSION_FORMAT_VERSION,
    generateSummaryWithUsage() {},
  };
  assert.doesNotThrow(() => assertPiSdkCompatibility(onlySummary, "summary"));
  const message = messageOf(() => assertPiSdkCompatibility({
    CURRENT_SESSION_VERSION: PI_SESSION_FORMAT_VERSION,
  }, "summary"));
  assert.match(message, /程序与 PI 依赖版本不匹配/);
  assert.match(message, /缺少 generateSummaryWithUsage/);
  assert.doesNotMatch(message, /createAgentSession/);
});
