// 会话层的录制载荷：按宿主真实的 stdin 形状写，配一条 provenance，指向
// docs/per-platform-verification.md 里那次真宿主验证。provenance 说的就是
// 承诺的边界——codex / codebuddy 各说各的，别合成一句「都验过」。
//
// 载荷故意用一句普通的 query、cwd 由探针给一个中性临时目录：没有项目身份时
// 适配器会回「project index unavailable」，这是稳定的 additionalContext，
// 不依赖用户当前项目、服务或密钥。
import { isRecord } from "./guards.js";

export interface SessionPayload {
  host: string;
  /** 产品 bin 目录下的文件名。 */
  bin: string;
  /** 放在 bin 后面的参数（antigravity 的事件名走 argv）。 */
  argv: string[];
  provenance: string;
  stdin: (cwd: string) => Record<string, unknown>;
  /** 通过返回 null；不通过返回缺什么。 */
  checkEnvelope: (value: Record<string, unknown>) => string | null;
}

const TOOL_INPUT = { query: "ans host verify" };

function checkHookSpecificOutput(value: Record<string, unknown>, requireEventName: boolean): string | null {
  const envelope = value.hookSpecificOutput;
  if (!isRecord(envelope)) return "缺少 hookSpecificOutput 信封";
  if (requireEventName && envelope.hookEventName !== "PreToolUse") {
    return `hookEventName 不是 PreToolUse（${String(envelope.hookEventName)}）`;
  }
  const hasContext = typeof envelope.additionalContext === "string" && envelope.additionalContext.length > 0;
  const hasDecision = typeof envelope.permissionDecision === "string" && envelope.permissionDecision.length > 0;
  if (!hasContext && !hasDecision) return "信封里既没有 additionalContext，也没有 permissionDecision";
  return null;
}

const ANTIGRAVITY_DECISIONS: Record<string, true> = {
  allow: true,
  deny: true,
  ask: true,
  force_ask: true,
  deny_unless_prior_grant: true,
};

export const SESSION_PAYLOADS: Record<string, SessionPayload> = {
  claude: {
    host: "claude",
    bin: "ans-hook-claude.cjs",
    argv: [],
    provenance: "docs/per-platform-verification.md — Verified: Claude Code 2.1.251, 2026-09-17.",
    stdin: (cwd) => ({
      hook_event_name: "PreToolUse",
      tool_name: "search_web",
      tool_input: TOOL_INPUT,
      cwd,
      session_id: "ans-host-verify",
    }),
    checkEnvelope: (value) => checkHookSpecificOutput(value, true),
  },
  codex: {
    host: "codex",
    bin: "ans-hook-codex.cjs",
    argv: [],
    provenance: "docs/per-platform-verification.md — Verified: codex-cli 0.142.5, 2026-09-17.",
    stdin: (cwd) => ({
      hook_event_name: "PreToolUse",
      tool_name: "search_web",
      tool_input: TOOL_INPUT,
      cwd,
      session_id: "ans-host-verify",
    }),
    checkEnvelope: (value) => checkHookSpecificOutput(value, true),
  },
  codebuddy: {
    host: "codebuddy",
    bin: "ans-hook-codebuddy.cjs",
    argv: [],
    provenance:
      "docs/per-platform-verification.md — Verified: CodeBuddy Code 2.151.0, 2026-09-16. "
      + "The probe matrix ran the long `node \"$(npm root -g)/...\"` command; the shipped "
      + "ans-hook-codebuddy bin form has not been re-run on a real host yet.",
    stdin: (cwd) => ({
      hook_event_name: "PreToolUse",
      tool_name: "search_web",
      tool_input: TOOL_INPUT,
      cwd,
      session_id: "ans-host-verify",
    }),
    // 真宿主只认 hookSpecificOutput 里的 decision 字段，不要求 hookEventName。
    checkEnvelope: (value) => checkHookSpecificOutput(value, false),
  },
  antigravity: {
    host: "antigravity",
    bin: "ans-hook-antigravity.cjs",
    argv: ["PreToolUse"],
    provenance:
      "docs/per-platform-verification.md — Verified: Antigravity CLI (agy) 1.2.5 and "
      + "Antigravity IDE 2.12.2, 2026-09-17. The IDE does not run hooks.",
    stdin: (cwd) => ({
      conversationId: "ans-host-verify",
      toolCall: { name: "search_web", args: TOOL_INPUT },
      workspacePaths: [cwd],
      stepIdx: 0,
    }),
    checkEnvelope: (value) => {
      const decision = value.decision;
      if (typeof decision !== "string" || ANTIGRAVITY_DECISIONS[decision] !== true) {
        return `缺少合法的 decision（${String(decision)}）`;
      }
      return null;
    },
  },
};
