// Shared hook pipeline for the four host adapters.
//
// Design: the runner owns every step the four hosts share — the adapters had
// copied the same stdin/parse/project/gate/decide/index/output/error pipeline
// line for line, so a host now supplies only the shapes that actually differ.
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
  /** Always 0 today: every hook path is fail-open. Kept as the host-facing result shape. */
  exitCode: number;
}

const REAL_RUNTIME: HookRuntime = { makePreToolUseDecision, makePostToolUseDecision, indexToProject };

export async function runHook(
  adapter: HookAdapter,
  io: HookIo,
  runtime: HookRuntime = REAL_RUNTIME,
): Promise<HookRunResult> {
  let input: string;
  try {
    input = typeof io.stdin === "string" ? io.stdin : await readStdin(io.stdin);
  } catch (error) {
    // A failed stdin read leaves nothing to dispatch; still fail open.
    return { stdout: "", stderr: errorLine(error), exitCode: 0 };
  }

  let stdin: Record<string, unknown>;
  try {
    stdin = asRecord(JSON.parse(input));
  } catch {
    // Fail-open: unparseable stdin = pass through.
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  let inv: HookInvocation | undefined;
  try {
    const event = adapter.readEvent(stdin, io.argv);
    const tool = adapter.readTool(stdin);
    const ctx = adapter.readContext(stdin, io);
    const projectRoot = ctx.projectPath ? resolveHookProject(ctx.projectPath, io.env).root : null;
    inv = { stdin, event, tool, ctx, projectRoot };
    return { stdout: serialize(await dispatch(adapter, runtime, inv)), stderr: "", exitCode: 0 };
  } catch (error) {
    // Fail-open: warn on stderr and exit 0. The adapter keeps the host's own
    // safe shape (Antigravity reads an empty PreToolUse as DENY, so it answers
    // with an explicit allow there). A throw before normalization finishes has
    // no event to ask about, so nothing is written — on Antigravity an empty
    // PreToolUse still reads as allow.
    let output: HookOutput;
    try {
      output = inv ? adapter.onError?.(inv, error) : undefined;
    } catch {
      output = undefined;
    }
    let stdout = "";
    try {
      stdout = serialize(output);
    } catch {
      stdout = "";
    }
    return { stdout, stderr: errorLine(error), exitCode: 0 };
  }
}

/** Bin wrapper: the same stdin → runHook → write → exit for every host. */
export async function runHookProcess(adapter: HookAdapter): Promise<void> {
  const result = await runHook(adapter, {
    stdin: process.stdin,
    argv: process.argv.slice(2),
    env: process.env,
    cwd: process.cwd(),
  });
  // Flush before exiting: process.exit() would drop whatever is still queued in
  // a piped stdout, so a large distilled result would reach the host truncated.
  await writeFlushed(process.stdout, result.stdout);
  await writeFlushed(process.stderr, result.stderr);
  process.exit(result.exitCode);
}

function writeFlushed(stream: NodeJS.WriteStream, text: string): Promise<void> {
  if (!text) return Promise.resolve();
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

// The stdin dialect Claude, Codex and CodeBuddy share: hook_event_name with a
// legacy `event` fallback, snake_case tool fields, and cwd as the project path.
export function readStandardEvent(stdin: Record<string, unknown>): string {
  const event = stdin.hook_event_name ?? stdin.event;
  return typeof event === "string" ? event : "";
}

export function readStandardTool(stdin: Record<string, unknown>): HookTool {
  return {
    name: asText(stdin.tool_name),
    input: asRecord(stdin.tool_input),
    response: stdin.tool_response,
  };
}

export function readStandardContext(stdin: Record<string, unknown>, io: HookIo): HookContext {
  // stdin.cwd is the host's working tree. When the host omits it, the hook
  // process's own start directory stands in (the host spawns the hook there) —
  // the same fallback the pre-refactor adapters used. This picks the path the
  // runner resolves; a path with no Git root or .ans/config.toml resolves to
  // null, and the hook then reports the project capability as unavailable.
  const cwd = asText(stdin.cwd) || io.cwd;
  return { cwd, sessionId: asText(stdin.session_id), projectPath: cwd };
}

/** The three readers every host on the standard stdin dialect binds. */
export const STANDARD_READERS = {
  readEvent: readStandardEvent,
  readTool: readStandardTool,
  readContext: readStandardContext,
} satisfies Pick<HookAdapter, "readEvent" | "readTool" | "readContext">;

/** The PostToolUse context envelope Claude and Codex share verbatim. */
type PostToolUseContextOutput = {
  hookSpecificOutput: {
    hookEventName: "PostToolUse";
    additionalContext: string;
  };
};

/**
 * The distilled summary rides hookSpecificOutput.additionalContext under the
 * PostToolUse event name. Nothing is written when there is no summary. The
 * literal keys are the hosts', not ours, so a typo fails at typecheck instead
 * of being dropped silently.
 */
export function postToolUseContext(decision: HookDecision): PostToolUseContextOutput | null {
  return decision.distilledOutput
    ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: decision.distilledOutput } }
    : null;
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

async function dispatch(
  adapter: HookAdapter,
  runtime: HookRuntime,
  inv: HookInvocation,
): Promise<HookOutput> {
  adapter.onStart?.(inv);
  const event = inv.event;
  if (event === "SessionStart" && adapter.sessionStart) {
    return adapter.sessionStart(inv);
  }
  if (event === "PreToolUse" || event === "PostToolUse") {
    return isAnsTool(inv.tool.name)
      ? await runToolUse(adapter, runtime, inv, event)
      : adapter.whenNotAnsTool?.(inv);
  }
  return adapter.onUnknownEvent?.(inv);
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

function errorLine(error: unknown): string {
  return HOOK_ERROR_PREFIX + (error instanceof Error ? error.message : String(error)) + "\n";
}

async function readStdin(stream: AsyncIterable<string | Buffer>): Promise<string> {
  // Concatenate the raw bytes first: decoding each chunk on its own turns a
  // multi-byte character split across chunks into replacement characters.
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
