// 会话层的录制载荷：按宿主真实的 stdin 形状写，配一条 provenance，指向
// docs/per-platform-verification.md 里那次真宿主验证。provenance 说的是历史
// 人工记录，不是这次探针刚跑出来的结论；codex / codebuddy 各说各的。
//
// 载荷故意用一句普通的 query、cwd 由探针给一个中性临时目录：没有项目身份时
// 适配器会回「project index unavailable」，这是稳定的 additionalContext，
// 不依赖用户当前项目、服务或密钥。
import { isRecord } from "./guards.js";

export const SESSION_HOSTS = ["claude", "codex", "codebuddy", "antigravity"] as const;
export type SessionHost = (typeof SESSION_HOSTS)[number];

export interface SessionPayload {
  host: SessionHost;
  /** 产品 package.json 里的命令名；落点由 commands.ts 查映射。 */
  bin: string;
  /** 放在 bin 后面的参数（antigravity 的事件名走 argv）。 */
  argv: string[];
  provenance: string;
  stdin: (cwd: string) => Record<string, unknown>;
  /** 通过返回 null；不通过返回缺什么。 */
  checkEnvelope: (value: Record<string, unknown>) => string | null;
}

const TOOL_INPUT = { query: "ans host verify" };
const PROVENANCE_PREFIX = "docs/per-platform-verification.md（历史人工记录，不是本次探针结论） — ";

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

/**
 * claude / codex / codebuddy 的 PreToolUse 形状一样，只有「要不要 hookEventName」
 * 不同（CodeBuddy 真宿主没要求这个字段）。
 */
function makeHookPayload(
  host: SessionHost,
  bin: string,
  provenance: string,
  requireEventName: boolean,
): SessionPayload {
  return {
    host,
    bin,
    argv: [],
    provenance,
    stdin: (cwd) => ({
      hook_event_name: "PreToolUse",
      tool_name: "search_web",
      tool_input: TOOL_INPUT,
      cwd,
      session_id: "ans-host-verify",
    }),
    checkEnvelope: (value) => checkHookSpecificOutput(value, requireEventName),
  };
}

export const SESSION_PAYLOADS: Record<SessionHost, SessionPayload> = {
  claude: makeHookPayload(
    "claude",
    "ans-hook-claude",
    PROVENANCE_PREFIX + "Verified: Claude Code 2.1.251, 2026-09-17.",
    true,
  ),
  codex: makeHookPayload(
    "codex",
    "ans-hook-codex",
    PROVENANCE_PREFIX + "Verified: codex-cli 0.142.5, 2026-09-17.",
    true,
  ),
  codebuddy: makeHookPayload(
    "codebuddy",
    "ans-hook-codebuddy",
    PROVENANCE_PREFIX
      + "Verified: CodeBuddy Code 2.151.0, 2026-09-16. "
      + "The probe matrix ran the long `node \"$(npm root -g)/...\"` command; the shipped "
      + "ans-hook-codebuddy bin form has not been re-run on a real host yet.",
    // 真宿主只认 hookSpecificOutput 里的 additionalContext / permissionDecision；
    // 不要求 hookEventName，这条只验证不强制那个字段。
    false,
  ),
  antigravity: {
    host: "antigravity",
    bin: "ans-hook-antigravity",
    // 事件名走 argv；PreInvocation 是这份接线里唯一能稳定拿到 injectSteps 的事件。
    argv: ["PreInvocation"],
    provenance: PROVENANCE_PREFIX
      + "Verified: Antigravity CLI (agy) 1.2.5 and Antigravity IDE 2.12.2, 2026-09-17. "
      + "The IDE does not run hooks.",
    stdin: (cwd) => ({
      conversationId: "ans-host-verify",
      invocationNum: 0,
      workspacePaths: [cwd],
      stepIdx: 0,
    }),
    checkEnvelope: (value) => {
      const steps = value.injectSteps;
      if (!Array.isArray(steps) || steps.length === 0) return "缺少 injectSteps";
      const hasMessage = steps.some(
        (step) => isRecord(step) && typeof step.ephemeralMessage === "string" && step.ephemeralMessage.length > 0,
      );
      return hasMessage ? null : "injectSteps 里没有 ephemeralMessage";
    },
  },
};
