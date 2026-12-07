# Claude Code integration

Verified host: **Claude Code 2.1.251** (Windows 11). We checked it with
headless `-p` stream-json probes on **2026-09-17**. The probe transcripts were
removed from the tree in 3f85fee8, when working notes stopped being tracked,
and are not republished here; the conclusions below are kept as the known
behavior of Claude Code 2.1.251 at that time. The project MCP file discovery
was re-checked on 2026-12-05; see §4.

These facts were checked on a real host. Do not guess them:

- **stdin field is `hook_event_name`.** Adapters also accept the old `event` field.
- **stdout must be wrapped in `hookSpecificOutput`.** A bare top-level
  `additionalContext`, `updatedToolOutput`, or `permissionDecision` is dropped
  without notice. Nested, `hookSpecificOutput.updatedToolOutput` does replace a
  PostToolUse tool result (hooks reference, §Decision control, checked
  2026-11-23); the ER-2 finding above was about the bare top-level form. We proved this with deny sentinels.
  `hookSpecificOutput.permissionDecision: "deny"` and the old
  `{decision:"block"}` both block the tool call. The same fields at top level
  do not block: the call runs anyway (`permission_denials: []`).
- **Settings hooks use the official schema**
  `{ "<Event>": [{ matcher, hooks: [{ type:"command", command, timeout }] }] }`.
  The old `{name,command,args}` shape is accepted silently, but it poisons the
  whole event column: every hook for that event is dropped.
- **Pre/PostToolUse hooks run headless but emit no stream-json events.**
  hook_started and hook_response only appear for SessionStart. Input
  validation failures (`{}` args) happen before hook dispatch, so a failed
  tool call never reaches hooks. Watch tool hooks through side effects (marker
  files, /index deltas), not the transcript.
- **`type:"http"` hooks in settings are silently dropped** (Claude Code
  2.1.251). Command hooks are the only settings path that works.
- **MCP tool calls do trigger hooks.** Both matcher `.*` and
  `mcp__anysearch__.*` work.

## 1. Install (fresh machine)

```bash
npm i -g @anysearch-cli/cli
ans doctor            # env/keys/providers self-check
ans domain docs       # optional: pin the demo domain
```

## 2. Keys

Set these at the user/OS level. Never write them into config files:
`ANYSEARCH_API_KEY`, `ANS_LLM_BASE_URL` + `ANS_LLM_API=chat` + `ANS_LLM_API_KEY`,
`ANS_LLM_PROVIDER` + `ANS_LLM_MODEL`, `ANS_LLM_CONTEXT_WINDOW` (optional), and
`EXA_API_KEY` / `TAVILY_API_KEY`.
`ANS_LLM_CONTEXT_WINDOW` is the real model window for custom endpoints. It
feeds request budgeting and the `{fraction}` L0 watermarks on `ans chat`. For
MCP `ans_chat` session and memory behavior, see
[mcp-server.md](mcp-server.md).
Claude's own model/proxy env (`ANTHROPIC_*`) lives in `~/.claude/settings.json`. <!-- machine-local: 用户级 ~ 路径引用（存量合规化） @ 2026-09-22 -->

## 3. Plugin server (once per machine)

```bash
ans-plugin-server     # 127.0.0.1:33333 by default, Bearer token auto-generated
```

On `≤0.0.3` there is no bin. Start it by hand:
`node "$(npm root -g)/@anysearch-cli/plugin/dist/server/index.cjs"`.
The server writes one owner-only token to `~/.ans/server-token`
(`%USERPROFILE%` on Windows) and publishes the address it actually bound in
`~/.ans/server.json`. Every hook reads those two files, so one
server serves every project; when 33333 is taken the server binds a free
port and hooks follow the published address. Each request names its project
(the workspace's Git root or `.ans/config.toml`), and the project index
lives in one database under `~/.ans/project-index.db`.

## 4. MCP registration — project `.mcp.json`

```json
{
  "mcpServers": {
    "anysearch": { "command": "ans-mcp", "args": [], "env": {} }
  }
}
```

An empty `env` is on purpose: the child inherits the host env.

Claude Code loads `.mcp.json` from the project root by itself — no flag, no
`--mcp-config`. Verified on 2.1.251 (2026-12-05): the same registration under
the name `mcp.json` does not appear in the `init` event's `mcp_servers`;
renamed to `.mcp.json`, the server connects and all five `mcp__anysearch__*`
tools show up. The probe was headless; interactive first-use trust was not part
of it. The commands and the raw `init` fields are in
[eval/claude-mcp-discovery-2026-12-05.md](eval/claude-mcp-discovery-2026-12-05.md).

`ans host connect claude` writes this file. Versions before this change wrote
`mcp.json`. Claude Code 2.1.251 does not auto-load that name, though it still
reads it when a script passes `--mcp-config mcp.json`. Leave the old file in
place, or remove only the `anysearch` entry: it may also carry CodeBuddy's
registration or another tool's entries.

To drive it headless, run
`claude -p "<prompt>" --output-format stream-json --verbose --dangerously-skip-permissions`.
`--verbose` is required for stream-json to include init, hook, and tool detail.
`--mcp-config <file>` still works when you keep the registration somewhere else.

## 5. Hooks — project `.claude/settings.json`

Shipped template: `@anysearch-cli/plugin/configs/claude/hooks.json`. It uses
the official schema, and the commands are the package's global bins:

```json
{
  "hooks": {
    "PreToolUse":  [{ "matcher": ".*",
      "hooks": [{ "type": "command", "command": "ans-hook-claude", "timeout": 5 }] }],
    "PostToolUse": [{ "matcher": ".*",
      "hooks": [{ "type": "command", "command": "ans-hook-claude", "timeout": 10 }] }],
    "SessionStart": [{ "matcher": "startup",
      "hooks": [{ "type": "command", "command": "ans-hook-session-start --envelope", "timeout": 5 }] }]
  }
}
```

`ans-hook-claude` dispatches Pre/PostToolUse internally, based on
`hook_event_name`. Narrow the matchers to `mcp__anysearch__.*` if you only
want ans_* tools intercepted.

What each event does:

| Event | Behavior |
|-------|----------|
| SessionStart | `hookSpecificOutput.additionalContext` carries the ans_* routing card, which goes into context |
| PreToolUse | recall preheat goes into `hookSpecificOutput.additionalContext`; the URL policy sends `permissionDecision` ask/deny inside the same `hookSpecificOutput`, judging any host written in `search_web.query`, `research_web.question`, `ans_chat.message` or `verticalParams`, plus a URL or path written in `verticalDomain` / `verticalSubDomain` (a bare id such as `ip.global` is a routing id, not a site) — bare domains like `example.com/a` count in the free-text fields, deny always first, and an empty allow list meaning no domain cap (deny still applies); a decision that rewrites the tool's arguments ships them as `hookSpecificOutput.updatedInput` |
| PostToolUse | distills `tool_response.results[]` into a `hookSpecificOutput.additionalContext` summary; also POSTs index entries to the plugin server (`/index`) |

On the URL policy: the hosts it judges are read from the fields whose text leaves
the machine. `recall_memory` and `query_knowledge` read the local index, so a URL
written there is not judged — widening or rewriting those queries would change
which rows come back. `verticalDomain` / `verticalSubDomain` are routing ids the
provider routes on, so only a URL or path written there counts; `ip.global` is an
id, not a site. A bare domain counts as a host when its last label is a real
TLD; file names (`main.py`), versions (`v1.2`), bare IPs, emails and `localhost`
are left alone. That list is a committed IANA snapshot refreshed by
`node packages/retriever/scripts/gen-tlds.mjs`; its `--check` compares the TLD
set, because IANA's version header moves almost daily without the set changing
(#941).

On the rewrite channel: `updatedInput` replaces the tool's whole input object,
so whatever sets it has to send the unchanged fields along. It works without a
`permissionDecision` — Claude Code then judges the changed call by its normal
rules. In auto mode the classifier had already reviewed the arguments Claude
wrote, not the rewritten ones, so a changed call can be refused and Claude
asked to send it again. That is the host's call, not something this hook works
around.

## 6. Plugin form (experimental)

The package is a valid Claude Code plugin. The tarball ships
`.claude-plugin/plugin.json`, `hooks/hooks.json`, and `.mcp.json`.
`claude plugin validate <pkg-dir>` passes. Load it per session with
`claude --plugin-dir <pkg-dir>` (you can repeat the flag; `--plugin-url`
fetches a .zip).

**Why it is experimental**: plugin hooks point at
`${CLAUDE_PLUGIN_ROOT}/dist/...`, and `CLAUDE_PLUGIN_ROOT` expansion is <!-- machine-local: POSIX env-var 路径引用（存量合规化） @ 2026-09-22 -->
broken on Windows (upstream issue #16116 chain). The settings.json path
in §5 is the supported one. The plugin skeleton exists so the same layout
works once the upstream bug is fixed.

## 7. Failure behavior

If the server is down, a key is missing, or stdin is bad, the hook exits 0 and
the session is unaffected. We checked this on a real host: we killed the
server on port 33333 in the middle of the probe matrix, and the session still
finished; all SessionStart hooks exited 0. The hooks are fail-open, so they
never block Claude.
