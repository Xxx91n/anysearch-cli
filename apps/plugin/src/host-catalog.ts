// Host catalog: what each wired host's hook and MCP wiring looks like, in that
// host's own shape.
// Design: the protocol data lives here and `hosts.ts` keeps only the write
// mechanics (where the file goes, which format, which ownership rule). The
// config generator reads the same units, and config-drift.test.ts compares its
// output with HEAD, so editing a template without regenerating turns red.
// The four hosts do not share one schema: Claude and CodeBuddy take settings
// JSON, Codex takes a TOML array table (the template is its JSON twin), and
// Antigravity takes a named-hook map whose invocation events are flat handlers.

import {
  antigravityToolMatcher,
  claudeToolMatcher,
  codebuddyToolMatcher,
  codexToolMatcher,
} from "./host-matchers.js";

/** One hook the host runs. */
interface HookUnit {
  event: string;
  /** The bin the host runs, plus any fixed args after it. */
  bin: string;
  args?: readonly string[];
  timeout: number;
}

/** A hook unit that carries a matcher (settings hosts, plus Antigravity's tool events). */
export type MatchedHookUnit = HookUnit & { matcher: string };

type CommandHook = {
  type: "command";
  command: string;
  timeout: number;
};

/**
 * One settings hook group. Type alias, not an interface: only object literal
 * types get the implicit index signature the TOML `Record<string, unknown>`
 * candidates need.
 */
export type HookGroup = {
  matcher?: string;
  hooks: CommandHook[];
};

/** What hookGroup renders: a matched hook without the event bookkeeping. */
type HookGroupInput = { matcher: string } & Omit<HookUnit, "event">;

/** The POSIX safe set used by apps/cli's `quoteForTargetShell`; compare with that one before changing this. */
const BARE_ARG = /^[A-Za-z0-9_./:@+=,-]+$/;

export const CLAUDE_HOOK_UNITS: readonly MatchedHookUnit[] = [
  { event: "PreToolUse", matcher: claudeToolMatcher(), bin: "ans-hook-claude", timeout: 5 },
  { event: "PostToolUse", matcher: claudeToolMatcher(), bin: "ans-hook-claude", timeout: 10 },
  { event: "SessionStart", matcher: "startup", bin: "ans-hook-session-start", args: ["--envelope"], timeout: 5 },
];

export const CODEBUDDY_HOOK_UNITS: readonly MatchedHookUnit[] = [
  { event: "PreToolUse", matcher: codebuddyToolMatcher(), bin: "ans-hook-codebuddy", timeout: 5 },
  { event: "PostToolUse", matcher: codebuddyToolMatcher(), bin: "ans-hook-codebuddy", timeout: 10 },
  { event: "SessionStart", matcher: "*", bin: "ans-hook-codebuddy", timeout: 5 },
];

// Codex hooks — verified on codex-cli 0.142.5:
// * official schema { "<Event>": [{ matcher, hooks: [{type,command,timeout}] }] }
//   (the old {name,command,args} shape silently registers zero hooks).
// * matcher is a FULL-MATCH regex — "mcp__anysearch__" never matches
//   "mcp__anysearch__search_web"; use a suffix-anchored pattern.
export const CODEX_HOOK_UNITS: readonly MatchedHookUnit[] = [
  { event: "PreToolUse", matcher: codexToolMatcher(), bin: "ans-hook-codex", timeout: 5 },
  { event: "PostToolUse", matcher: codexToolMatcher(), bin: "ans-hook-codex", timeout: 10 },
  { event: "SessionStart", matcher: "startup", bin: "ans-hook-session-start", args: ["--envelope"], timeout: 5 },
];

const ANTIGRAVITY_TOOL_HOOK_UNITS: readonly MatchedHookUnit[] = [
  { event: "PreToolUse", matcher: antigravityToolMatcher(), bin: "ans-hook-antigravity", args: ["PreToolUse"], timeout: 5 },
  { event: "PostToolUse", matcher: antigravityToolMatcher(), bin: "ans-hook-antigravity", args: ["PostToolUse"], timeout: 10 },
];

const ANTIGRAVITY_INVOCATION_HOOK_UNITS: readonly HookUnit[] = [
  { event: "PreInvocation", bin: "ans-hook-antigravity", args: ["PreInvocation"], timeout: 5 },
  { event: "PostInvocation", bin: "ans-hook-antigravity", args: ["PostInvocation"], timeout: 10 },
  { event: "Stop", bin: "ans-hook-antigravity", args: ["Stop"], timeout: 5 },
];

/**
 * MCP registration in Claude's `.mcp.json` and CodeBuddy's `mcp.json`. The empty
 * env is deliberate: the MCP child inherits the host environment, so keys stay
 * out of the config file.
 */
export const MCP_SERVER_CANDIDATE = { command: "ans-mcp", args: [], env: {} };

/** Codex registers MCP servers in `config.toml` and names its own timeout key. */
export const CODEX_MCP_CANDIDATE = { command: "ans-mcp", startup_timeout_sec: 60 };

/**
 * The only token prefix allowed to carry a shell variable; any other `$` is a
 * data error, not something to expand. The value ends with the slash, so
 * append a bare path after it.
 */
export const PLUGIN_ROOT_PREFIX = "${CLAUDE_PLUGIN_ROOT}/";

/**
 * Quote one token by POSIX sh rules: anything outside the bare set gets double
 * quotes, with backslash, double quote, and backtick escaped. The only `$`
 * token allowed is the generator's `${CLAUDE_PLUGIN_ROOT}/...`; any other
 * variable or command substitution throws instead of running silently.
 */
function quoteHookArg(arg: string): string {
  if (BARE_ARG.test(arg)) return arg;
  if (arg.includes("$")) {
    const onlyPluginRoot = arg.startsWith(PLUGIN_ROOT_PREFIX) && !arg.slice(PLUGIN_ROOT_PREFIX.length).includes("$");
    if (!onlyPluginRoot) throw new Error("hook command arg carries an unapproved shell variable: " + arg);
  }
  const escaped = arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`");
  return '"' + escaped + '"';
}

function commandLine(spec: Pick<HookUnit, "bin" | "args">): string {
  return [spec.bin, ...(spec.args ?? [])].map(quoteHookArg).join(" ");
}

function commandHook(spec: Omit<HookUnit, "event">): CommandHook {
  return { type: "command", command: commandLine(spec), timeout: spec.timeout };
}

/** One settings hook group. Claude, CodeBuddy, and the Codex TOML value share it. */
export function hookGroup(spec: HookGroupInput): HookGroup {
  return { matcher: spec.matcher, hooks: [commandHook(spec)] };
}

/** Same alias-not-interface reason as HookGroup. */
type SettingsHooks = { hooks: Record<string, HookGroup[]> };

/** `{ hooks: { Event: [group] } }` — the settings-JSON wrapper Claude and CodeBuddy use, and the Codex template's JSON twin. */
function settingsHooks(units: readonly MatchedHookUnit[]): SettingsHooks {
  const hooks: Record<string, HookGroup[]> = {};
  for (const unit of units) (hooks[unit.event] ??= []).push(hookGroup(unit));
  return { hooks };
}

/**
 * Antigravity's named-hook map: tool events wrap the group in `hooks[]`,
 * invocation events are flat handlers.
 */
export function antigravityHookMap(): Record<string, unknown[]> {
  const hooks: Record<string, unknown[]> = {};
  for (const unit of ANTIGRAVITY_TOOL_HOOK_UNITS) hooks[unit.event] = [hookGroup(unit)];
  for (const unit of ANTIGRAVITY_INVOCATION_HOOK_UNITS) hooks[unit.event] = [commandHook(unit)];
  return hooks;
}

export const WIRED_HOSTS = ["claude", "codex", "codebuddy", "antigravity"] as const;
export type WiredHost = (typeof WIRED_HOSTS)[number];

/**
 * Antigravity's hook-side context staging file under the artifact directory.
 * Shared by the hook adapter and the CLI host-verify payload so the two sides
 * cannot drift apart.
 */
export const ANTIGRAVITY_PENDING_FILE = "ans-pending.jsonl";

/** Antigravity's fallback rules file under `.antigravity/rules/`. Shared by the writer and the help text. */
export const ANTIGRAVITY_MDC_FILE = "ans.mdc";

/** The exact object each `configs/<host>/hooks.json` template holds. */
export const HOST_HOOK_CONFIGS: Record<WiredHost, Record<string, unknown>> = {
  claude: settingsHooks(CLAUDE_HOOK_UNITS),
  codex: settingsHooks(CODEX_HOOK_UNITS),
  codebuddy: settingsHooks(CODEBUDDY_HOOK_UNITS),
  antigravity: { anysearch: antigravityHookMap() },
};
