// Shared hook pipeline for the four host adapters.
//
// Design: the runner owns everything the hosts do the same way — read stdin,
// parse it, normalize event / tool / project / session, gate on isAnsTool, run
// the Pre/Post decision, index the Post output, serialize what the host gets,
// and fail open with the error prefix. An adapter supplies only its own
// shapes: where the event, tool and context live, what to print, and the
// events no other host has (Antigravity's invocation hooks).
//
// runHook returns the result instead of exiting, so tests can drive the whole
// pipeline with a fake adapter. runHookProcess is the thin bin wrapper.

import { HOOK_ERROR_PREFIX } from "@anysearch-cli/kernel/hook-error-prefix";
import { isAnsTool, unwrapToolResponse, type HookDecision, type HookInput } from "./core.js";
import { resolveHookProject } from "./project-identity.js";
import { indexToProject } from "./index-entries.js";
import { makePostToolUseDecision } from "./distill.js";
import { makePreToolUseDecision } from "./preheat.js";

/** What an adapter hands back for stdout: an object, raw text, or nothing. */
export type HookOutput = string | Record<string, unknown> | null | undefined;

export type ToolEvent = "PreToolUse" | "PostToolUse";

export interface HookTool {
  name: string;
  input: Record<string, unknown>;
  /** The host's raw PostToolUse payload; the runner unwraps content blocks. */
  response?: unknown;
}

export interface HookContext {
  cwd: string;
  sessionId: string;
  /** Path the project identity is resolved from; "" when the host names no single project. */
  projectPath: string;
}

export interface HookInvocation {
  stdin: Record<string, unknown>;
  event: string;
  tool: HookTool;
  ctx: HookContext;
  /** Resolved project root, or null when the host named no project. */
  projectRoot: string | null;
}

export interface HookAdapter {
  readEvent(stdin: Record<string, unknown>, argv: string[]): string;
  readTool(stdin: Record<string, unknown>): HookTool;
  readContext(stdin: Record<string, unknown>, io: HookIo): HookContext;
  /** Runs on every invocation before the event is dispatched. */
  onStart?(inv: HookInvocation): void;
  /** SessionStart only; hosts without it keep the event on their own bin. */
  sessionStart?(inv: HookInvocation): HookOutput;
  /** PreToolUse / PostToolUse for an ans tool, after the decision (and, on Post, the index write). */
  onToolUse?(inv: HookInvocation, decision: HookDecision): HookOutput;
  /** Every event that is not SessionStart / PreToolUse / PostToolUse. */
  onUnknownEvent?(inv: HookInvocation): HookOutput;
  /** PreToolUse / PostToolUse for a tool that is not ours. */
  whenNotAnsTool?(inv: HookInvocation): HookOutput;
  /** After the runner wrote the error prefix; the adapter keeps the host's safe shape. */
  onError?(inv: HookInvocation, error: unknown): HookOutput;
}

export interface HookIo {
  /** Host stdin: the raw text, or the stream to drain. */
  stdin: string | AsyncIterable<string | Buffer>;
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface HookRuntime {
  makePreToolUseDecision(input: HookInput): Promise<HookDecision>;
  makePostToolUseDecision(input: HookInput): HookDecision;
  indexToProject(
    projectRoot: string | null,
    toolName: string,
    entries: HookDecision["indexEntries"],
    sessionId: string,
  ): Promise<void>;
}

export interface HookRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const REAL_RUNTIME: HookRuntime = { makePreToolUseDecision, makePostToolUseDecision, indexToProject };

export async function runHook(
  adapter: HookAdapter,
  io: HookIo,
  runtime: HookRuntime = REAL_RUNTIME,
): Promise<HookRunResult> {
  const input = typeof io.stdin === "string" ? io.stdin : await readStdin(io.stdin);

  let stdin: Record<string, unknown>;
  try {
    stdin = asRecord(JSON.parse(input));
  } catch {
    // Fail-open: unparseable stdin = pass through.
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  const event = adapter.readEvent(stdin, io.argv);
  const tool = adapter.readTool(stdin);
  const ctx = adapter.readContext(stdin, io);
  const projectRoot = ctx.projectPath ? resolveHookProject(ctx.projectPath, io.env).root : null;
  const inv: HookInvocation = { stdin, event, tool, ctx, projectRoot };

  let output: HookOutput;
  let stderr = "";
  try {
    adapter.onStart?.(inv);
    if (event === "SessionStart" && adapter.sessionStart) {
      output = adapter.sessionStart(inv);
    } else if (event === "PreToolUse" || event === "PostToolUse") {
      output = isAnsTool(tool.name)
        ? await runToolUse(adapter, runtime, inv, event)
        : adapter.whenNotAnsTool?.(inv);
    } else {
      output = adapter.onUnknownEvent?.(inv);
    }
  } catch (error) {
    // Fail-open: warn on stderr, exit 0, and let the adapter keep the host's
    // own safe shape (Antigravity reads an empty PreToolUse as DENY, so it
    // answers with an explicit allow there).
    stderr = HOOK_ERROR_PREFIX + (error instanceof Error ? error.message : String(error)) + "\n";
    output = adapter.onError?.(inv, error);
  }

  return { stdout: serialize(output), stderr, exitCode: 0 };
}

/** Bin wrapper: the same stdin → runHook → write → exit for every host. */
export async function runHookProcess(adapter: HookAdapter): Promise<void> {
  const result = await runHook(adapter, {
    stdin: process.stdin,
    argv: process.argv.slice(2),
    env: process.env,
    cwd: process.cwd(),
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

async function runToolUse(
  adapter: HookAdapter,
  runtime: HookRuntime,
  inv: HookInvocation,
  event: ToolEvent,
): Promise<HookOutput> {
  const base: HookInput = {
    event,
    toolName: inv.tool.name,
    toolInput: inv.tool.input,
    projectPath: inv.projectRoot ?? "",
    sessionId: inv.ctx.sessionId,
  };
  if (event === "PreToolUse") {
    const decision = await runtime.makePreToolUseDecision(base);
    return adapter.onToolUse?.(inv, decision);
  }
  const decision = runtime.makePostToolUseDecision({ ...base, toolOutput: parseToolResponse(inv.tool.response) });
  await runtime.indexToProject(inv.projectRoot, inv.tool.name, decision.indexEntries, inv.ctx.sessionId);
  return adapter.onToolUse?.(inv, decision);
}

/** A stdin field read as text; anything else reads as "". */
export function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A stdin field read as a plain object; arrays and scalars read as {}. */
export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseToolResponse(response: unknown): Record<string, unknown> {
  const unwrapped = unwrapToolResponse(response);
  if (unwrapped.kind === "string") {
    try {
      return JSON.parse(unwrapped.text!);
    } catch {
      return { text: unwrapped.text };
    }
  }
  return unwrapped.kind === "object" ? unwrapped.object! : {};
}

function serialize(output: HookOutput): string {
  if (output === null || output === undefined) return "";
  return typeof output === "string" ? output : JSON.stringify(output);
}

async function readStdin(stream: AsyncIterable<string | Buffer>): Promise<string> {
  let input = "";
  for await (const chunk of stream) input += chunk;
  return input;
}
