# DeepSeek Harness (dsh) integration — @anysearch-cli/dsh-plugin

DeepSeek Harness is the sixth verified agent host. The integration has two
surfaces. A thin Cordis bundle mounts the anysearch hooks layer inside the
host process. It also registers the five `ans_*` tools natively on
`ctx.tools` (R90: the Phase-1 MCP-client bridge row is retired; see the
legacy section). All business logic stays on the server. Hooks reach the
anysearch server at the address it publishes (`127.0.0.1:33333` by default).
Tool calls reach `ans-mcp` over its HTTP transport (the endpoint is resolved
per call: `ANS_MCP_URL`, else the active domain's live discovery record
`~/.ans/mcp/<domain>.json`, else `127.0.0.1:3001/mcp`). The dsh process holds
no retrieval logic, no secrets beyond the shared IPC credentials, and no
database access.

Tried with `@deepseek-ai/dsh@0.2.2-rc.1`. The web profile loaded the plugin
unchanged, a browser chat turn ran, the routing card showed up, preheat recall
fired, and a live patch reload moved the next model request to a new port.
Evidence is the verification comment on #252 (exit 0, 16/16 checks). The
anysearch server, MCP endpoint, and model were local simulated services. On
the same host version the approval channel was also verified on the
interactive path: allow once, reject, cancel, and the headless "no channel"
refusal all matched the host's recorded outcomes (see "Approval channel"
below). R90: the native tool plane was implemented and unit-tested against
the API pinned then (`@deepseek-ai/dsh-*@0.1.7-rc.1`). The current pinned API
is `@deepseek-ai/dsh-*@0.2.2-rc.1`; the bridge row remains retired
(`cordis.patch.yml` now ships the plugin row only).

## Phase 1 (RETIRED — R90) — MCP bridge only (no bundle)

> The bundle no longer ships this row. R90 moved the five tools onto native
> `ctx.tools` registration. This section stays as the manual/legacy path: for
> example, a profile that wants the bridge without the bundle, or a rollback
> of the R90 change (revert commit T4).

Register the official MCP client bridge in the profile's user patch so the
five `mcp__anysearch__*` tools appear on `ctx.tools`. Edit
`$DSH_HOME/profiles/<name>/cordis.patch.yml`:

```yaml
- insert:
    - id: mcp-anysearch
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: anysearch
        transport: stdio
        command: ans-mcp
        args: []
        toolCallTimeoutMs: 60000
        failOnStartupError: false
        reconnect:
          enabled: true
          initialDelayMs: 500
          maxDelayMs: 30000
          maxAttempts: 10
```

Phase-1 behavior (verified):

- Rows are added with `- insert:` and the complete row (`id` plus `name` plus
  `config`). An `- id:` entry that targets a missing row only warns
  (`patch: entry "mcp-anysearch" not found`).
- `config` replaces the whole targeted row. It never merges. Any override
  (for example, pointing `command` at a repo-local `ans-mcp` build) must
  restate every key, or the row loses them.
- Two `insert` entries with the same `id` are a hard loader error
  (`duplicate loader entry id`). On the native path the bundle owns no bridge
  row. A hand-inserted `mcp-anysearch` row is only the rollback escape
  hatch. User overrides use `- id:` entries.
- The legacy bridge namespace was
  `mcp__anysearch__{search_web,research_web,recall_memory,query_knowledge,ans_chat}`.
  The native plane registers the bare names `ans_search_web` … `ans_ans_chat`
  directly on `ctx.tools`.
- `failOnStartupError: false` plus `reconnect` keep the host booting when the
  MCP server is absent. anysearch is fail-open by contract.

## Phase 2 — hooks bundle (recommended)

```sh
pnpm pack --pack-destination <tmp>          # in apps/dsh-plugin
dsh plugin --profile <name> add <tmp>/anysearch-cli-dsh-plugin-<version>.tgz
# post-publish equivalent: dsh plugin --profile <name> add @anysearch-cli/dsh-plugin
```

`dsh plugin add` installs the package into the profile (zero runtime deps, so
no `pendingBuilds` approval) and registers it under `dsh.profile.bundles`.
The bundle's own `cordis.patch.yml` inserts the plugin row only. Tool
registration happens inside `apply()` through `ctx.tools.register`. Check it
with `dsh --profile <name> --dump-config`: the bundle layer shows
`# == @anysearch-cli/dsh-plugin` with the single row. A user-layer override
shows a `patched by` marker.

Hook surfaces mounted by the bundle. All of them go over HTTP IPC to the
anysearch server and are fail-open: a dead server never blocks the agent.

| Surface | Behavior |
| --- | --- |
| `agent/created` | with `source === 'startup'`, `agent.inject()` writes the routing card as a durable user message (next request). Resume, clear, and compact are skipped. |
| `ctx.systemPrompt` | registers the `anysearch:routing-card` section (every request) |
| `tools/pre-execute` | URL policy check: `deny` on denylist hosts, `ask` on non-allowlist. It is fail-closed on URLs when the policy is unreachable. Recall preheat is injected into the next request. |
| `tools/post-execute` | appends the distilled result summary to `additionalContexts`, and (#307) sends the project-index write (`POST /index`). The listener awaits that write, so on a host that awaits `tools/post-execute` it belongs to the call instead of becoming a tail nobody owns. **Not verified on a real dsh host**: the host's await behaviour is documented upstream and exercised here only through a mock context; the unit tests prove the listener waits, not that the host does. |
| `tools/result` | unused since #307: the host does not await this notification, so a write there would be a task with no owner. The index write moved into the awaited post-execute above. |
| `ctx.tools.register` | five native `ans_*` tools; `execute` is pure transport: MCP `tools/call` JSON-RPC over HTTP, with zero business logic in the bundle. Every MCP tool now runs as its own task (#303 for `ans_chat`, #304 for the other four) and reports it in `structuredContent.closeout`; the id rides the tool VALUE so the index write can name it as its parent. |

How those writes are accounted for (#307). A hook process lives for one tool
event; the write it asks for runs in the long-lived anysearch service, which
registers it as a follow-up task (`entry = "server"`, `origin = "follow-up"`)
in the shared durable DB. `/index` answers only after that task's row ends; the
`/policy` audit runs behind the answer instead, because waiting would spend the
hook's 3-second policy budget on a store write. An upgrade coordinator therefore
sees the tail while it runs instead of reading an idle service, and a caller that
names no parent gets no invented link — the registry records "unknown parent"
rather than a dangling id.

Server endpoints used: `GET /policy?project=<root>`, `POST /recall`, and
`POST /index` on the published address (`ANS_SERVER_URL` overrides it; the
default is `http://127.0.0.1:33333`). They use the shared
`ANS_SERVER_TOKEN` / `~/.ans/server-token` credential and pass
`traceparent` plus `x-anysearch-session-id`. Every project-scoped request
names the project (a Git root or `.ans/config.toml`); without one the
hook reports the capability as unavailable. Tool execution posts MCP JSON-RPC
to `POST {base}/mcp`, where `{base}` is resolved on every call: `ANS_MCP_URL`
when set, otherwise the active domain's live discovery record
`~/.ans/mcp/<domain>.json` (`pid` alive), otherwise `http://127.0.0.1:3001`.
Serve it with `ans-mcp --transport http` (standalone) or
`ans-mcp --transport http --daemon` (shared daemon for the Active Domain).
Both HTTP modes exit after 30 minutes idle by default (`ANS_MCP_IDLE_MS`
overrides the window, including `0` to disable). When a bridge or the operator
brings the daemon back, the next dsh call re-reads discovery and re-handshakes.
In-flight `/mcp` requests hold the idle timer and finish; a request arriving
after the exit starts (or while the daemon is gone) fails clearly and is never
replayed. `ANS_MCP_URL` must be an `http(s)` URL. A non-loopback endpoint must use
`https://` and an explicit `ANS_MCP_KEY` or `ANS_SERVER_TOKEN`; the shared
token file is only sent to loopback endpoints. Loopback endpoints may keep
plain `http://`.
The Bearer token is resolved on every call as `ANS_MCP_KEY > ANS_SERVER_TOKEN >
~/.ans/server-token`; the token file is read-only (the bundle never creates
one), and a non-empty `ANS_MCP_KEY` strictly overrides the install token. The
bundle caches a stateless initialize handshake per endpoint and bearer. A
failed handshake is not cached: the call returns a clear error and the next
call tries again. HTTP failures report their status; auth rejections drop the
cached channel and do not trigger a background handshake. Session errors
re-handshake once. A transport failure re-reads discovery and re-handshakes
once for the next call, never replays the failed request (`ans_chat` can have
side effects), and returns a clear error instead of an empty `{content:[]}`
result. The plugin does not spawn or ensure a daemon in v1. An upstream
`isError` becomes a tool error.

## Layering rules (verified on the real loader)

- Bundle patches apply in `dsh.profile.bundles` order. The user patch applies
  last, so user overrides win.
- Override a bundle row with `- id: <row-id>` entries. Patch the fields you
  need. For `config`, restate every key: the whole row is replaced.
- Live reload comes from `dsh-hmr`, which the shipped `web` template enables.
  The old `patchReload` profile field was removed in 0.1.7, so do not add it.
  Verified with 0.2.2-rc.1: changing the `llm-deepseek` baseURL
  in the user patch while the host was running sent the next request to the
  new port, and the `anysearch:routing-card` section still appeared exactly
  once (no duplicate registration).
- Upgrade check: after bumping `@deepseek-ai/dsh`, diff
  `--dump-default-config` to confirm the bundle rows still land. A future dsh
  release that ships its own `mcp-anysearch` id would collide (the
  duplicate-insert rule). That is exactly what the diff catches.

## Verification transcript (rerunnable)

Headless profile, isolated `$DSH_HOME`. The older headless record is
historical. The web run is recorded in the #252 verification comment.

```sh
# install + register
pnpm pack --pack-destination <tmp>          # apps/dsh-plugin
dsh plugin --profile headless add <tmp>/anysearch-cli-dsh-plugin-<version>.tgz
dsh --profile headless --dump-config        # bundle layer + patched-by markers

# live turn (task positional; exits after one task)
dsh --profile headless "<task>"
```

Verified on the wire:

- the routing-card message and the system-prompt section appear in the first
  model request;
- `anysearch preheat` context appears in a later request;
- a denylisted URL in tool arguments returns a tool error
  `requires approval` (URL gating is fail-closed by the /0055 contract);
- the distilled summary is appended to `additionalContexts`, and `POST /index`
  carries real result entries with `x-anysearch-session-id`.

Those observations predate #307. What #307 changes is *when* the write happens:
it now runs inside `tools/post-execute` and the listener awaits it, and the
request body names the MCP call's task as `parentTaskId` when the host holds
one. That "the host waits too" half is documented for the host, not measured
here — the unit tests use a mock context, so they prove the listener waits and
the id round-trips, not the real host's ordering. Unit coverage:
`apps/dsh-plugin/test/dsh-plugin.test.ts` (the request is on the wire when the
listener resolves — no sleep is used) and `apps/plugin/test/post-work.test.ts`
(the server's follow-up row is ended before the `/index` response goes out).
The verification above still stands for the wire shape, not for the new
ordering, and nothing in this ticket was re-run on a real dsh host.

## Approval channel (verified on the real host)

When a tool argument carries a URL, `tools/pre-execute` decides `deny`, `allow`,
or `ask`. Our plugin only produces that decision. What happens after `ask` is
the host's work: it asks its composed approval answerers and turns the answer
into `allowed-once`, `rejected`, `cancelled`, or `unavailable`.

`node scripts/dsh-approval-acceptance.mjs` checks that handoff end to end. It
uses a real model route, a real `ans-mcp` HTTP server, and the real host; only
the model endpoint may be a gateway rather than DeepSeek's own API. It runs
against whatever `dsh` is on `PATH` (set `DSH_BIN` to use another one), so there
is no pinned version in the script.

Every scenario runs in one temporary directory: `DSH_HOME`, the default
workspace, both local servers, their stores, and the model patch all live
there. The directory and every child process are removed on exit; pass `--keep`
to inspect it. The real home directory is never written.

| Scenario | What the script drives | What it asserts |
| --- | --- | --- |
| allow once | browser turn, click "Allow once" | `approval/decided` = `allowed-once`, the tool returns real search content |
| reject | browser turn, click "Reject" | outcome `rejected`, the model sees `the user rejected tool "ans_search_web"` instead of a result |
| cancel | stop the running turn while the approval panel is open | outcome `cancelled`, the model sees `tool call aborted before dispatch` |
| no channel | `dsh headless` with the same profile | outcome `unavailable`, the model sees `requires approval, but no approval channel is available` |

Run it with:

```sh
ANS_LLM_BASE_URL=... ANS_LLM_API_KEY=... ANS_LLM_MODEL=... \
ANS_ACCEPTANCE_PLAYWRIGHT=<playwright-core module or directory> \
ANS_ACCEPTANCE_BROWSER=<browser executable> \
node scripts/dsh-approval-acceptance.mjs
```

`ANS_ACCEPTANCE_PLAYWRIGHT` points at an installed `playwright-core` or
`playwright`; `ANS_ACCEPTANCE_BROWSER` is optional when Playwright's own
browser download is present. Both environment variables are only for the
browser driver, not for the host. The script needs Node 22.15 or newer, because
it reads the host's zstd session logs with `zlib.zstdDecompressSync`.

The session log is the receipt: each run writes `approval/asked`, then the
matching `approval/decided`, then the tool result. The script reads those
three events and fails if the pair is missing, if the outcomes disagree, or if
the denied call is presented to the model as a success.

What the run does not cover:

- Only the terminal answerer is exercised. A multi-answerer chain where one
  listener returns `next()` and another answers is host behaviour; this script
  does not compose such a chain.
- `unavailable` is checked on the headless profile, because a headless profile
  composes no answerer. The other three outcomes run on the interactive path.
- The sandbox pre-acknowledges the product preview notice
  (`ui-settings-general.welcomeNoticeVersion`), so the page opens on the
  composer instead of a modal. That row is test setup, not product behaviour.
- The reject and cancel scenarios prove the recorded decision and the
  model-facing error, not zero network calls: the script does not count MCP
  requests. The host refuses before dispatch by contract; this run does not
  measure that independently.
- The script packs `apps/dsh-plugin`, whose `prepack` builds `lib/` from
  source (`lib/` is gitignored, so a fresh checkout has none). If
  `apps/plugin/dist` or `apps/mcp/dist` is missing, it builds those in place
  too. Build output stays in the repo; only runtime state is sandboxed.

## Limitations (this round)

- The web run used local simulated services for the anysearch server, the MCP
  endpoint, and the model. It proves plugin load, the routing card, preheat,
  a native tool call, `/index`, live reload, host shutdown, and port release.
  It does not prove real retrieval or real-model behavior.
- Native tool-call timeouts are per-tool budgets inside the bundle
  (search 30 s / recall 15 s / knowledge 60 s / research+chat 300 s). The
  bridge `toolCallTimeoutMs` knob no longer applies.
- npm publish is deferred to the release track. The package already ships
  `private: false` plus `publishConfig`, so publishing is a release step, not
  a code change.
