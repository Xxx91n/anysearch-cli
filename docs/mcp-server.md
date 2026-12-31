# MCP server reference

This page is the reference for the `@anysearch-cli/mcp` server (`ans-mcp`).
It covers the five tools, what results mean, both transports, environment
and auth, the `ans_chat` session handle, how the two protocol versions
behave, and the upstream provider matrix. Known limitations and their
history live in [limitations.md](limitations.md).

## Start the server

```bash
ans-mcp                                            # stdio transport (default)
ans-mcp --bridge                                   # thin stdio bridge to the shared HTTP daemon
ans-mcp --transport http --port 3001               # Streamable HTTP (standalone)
ans-mcp --transport http --daemon                  # shared daemon for the Active Domain
ans mcp                                            # same process, routed by the product launcher
ans mcp --bridge                                   # same thin stdio bridge through the launcher
ans mcp --daemon                                   # same shared daemon through the launcher
ans mcp status                                     # read-only status for the Active Domain
```

The complete product ships the MCP entry (`mcp/dist/index.js`). `ans mcp`
routes to that entry in the same process: it does not load the CLI bundle,
spawn a second Node process, or write an `entry=cli` process row. A directly
launched `ans-mcp` and `ans mcp` both register one `entry=mcp` row when the
server starts. `ans mcp --version` / `-v` prints the product version,
`ans mcp --installation` reports `entryRole: "ans-mcp"` and the MCP executable,
and `ans mcp --help` / `-h` prints the usage to stderr and exits 0 without
starting the server or registering a process row. The MCP entry
(`mcp/dist/index.js`) answers `--version` / `-v` with its package version and
`--help` / `-h` with the same usage, also without starting the server. Unknown
arguments, invalid `--transport` / `--port` values and conflicting mode flags
exit 2 with usage.

`ans mcp status` is the read-only diagnostic for the Active Domain: it reads
the discovery file (`~/.ans/mcp/<domain>.json`), probes a recorded daemon's
`/health` with the read-only token, lists open `entry=mcp` process rows, open
`mcp.*` task rows, the upgrade admission and the upgrade pause record. It never
starts or stops a server, kills a process, mints a token, or writes the
database. `ans mcp stop` is not implemented; unknown subcommands exit 2.

From a source checkout, the same entry is
`node apps/mcp/dist/index.js [--bridge | [--transport http] [--port <n>] [--daemon]]`.

The Active Domain is resolved the same way every other entry resolves it
(`resolveActiveDomain`, `packages/store/src/local-service.ts`): `ANS_DOMAIN`
from the process environment when it is set, otherwise the persisted selection
in `~/.ans/config.env` (where `ans domain <name>` saves the current
domain). `ans mcp` backfills other persisted keys from `config.env` into unset
environment variables, but never copies `ANS_DOMAIN` into the environment; the
server resolves the persisted domain itself. An explicitly empty `ANS_DOMAIN`
means "no domain here" and does not fall back to the file. A declared domain
that cannot be established stops the server at startup instead of fanning out
with the allowlist gone. The server snapshots the domain when it starts; a
different selection needs a new process (see below).

- **stdio** — one server and one engine for the whole process. JSON-RPC
  frames are newline-delimited on stdin/stdout. Diagnostics go to stderr
  only, because stdout is the protocol channel. The ready line is
  `anysearch MCP server: stdio transport ready`.
- **Streamable HTTP** — `POST /mcp` only, stateless. Each request gets a
  fresh `McpServer`, with no `Mcp-Session-Id` and JSON responses
  (`enableJsonResponse: true`, `keepAliveMs: 0`). Standalone `GET /health`
  returns `{ "status": "ok", "server": "anysearch-mcp", "version": <pkg version> }`.
- HTTP binds `127.0.0.1` only. Other hosts cannot reach it.
- **Idle exit** — standalone HTTP exits after 30 minutes idle by default
  (`ANS_MCP_IDLE_MS` overrides the window, including `0` to disable); stdio
  never enables idle exit. In-flight `/mcp` requests, in-process MCP tasks and
  pending memory writes count as activity; `/health` does not reset the
  countdown. Standalone keeps the current cwd, its optional `ANS_MCP_KEY`
  check (every HTTP request, `/health` included, when set), and has no
  discovery file, singleton lock or install-token daemon auth; it registers
  one `entry=mcp` process row that is ended on exit.
- The server identity is name `anysearch`, and the version is the MCP
  package version.

### Shared daemon (`--daemon`)

`--daemon` (or `ans mcp --daemon`) starts one shared HTTP daemon for the
resolution of the Active Domain. It implies `--transport http`, binds
`127.0.0.1` only, and exits on its own after 30 minutes of inactivity by
default (`ANS_MCP_IDLE_MS` overrides the window, including `0` to disable;
stdio never enables idle exit) or when its process is stopped.

- **Discovery** — the daemon writes `~/.ans/mcp/<domain>.json` with
  `{ version: 1, url, pid, startedAt, buildId, domain, host, instanceId }`
  (`buildId` is `null` when no stamped `build-info.json` is present). The file
  is mode `0600` on POSIX and inherits the owner-only ACL from `~/.ans` on
  Windows. `ANS_MCP_SERVER_REGISTRY` overrides the path for tests. Corrupt,
  wrong-host, non-loopback, wrong-domain or dead-owner records read as absent;
  shutdown removes only this process's own record. A healthy daemon already
  serving the same domain refuses a second start, and a per-domain lock beside
  the discovery file refuses concurrent starts.
- **Neutral cwd** — at startup the daemon creates `~/.ans/mcp-neutral` (mode
  `0700` on POSIX, owner-only ACL on Windows) and switches the process into it
  before building the engine. `memory-pipeline` preference lookup
  (`process.cwd()`) and project-scoped config therefore see the neutral
  directory, not the launching checkout: the project `.ans/config.toml` is
  skipped, and MCP `ans_chat` sessions started there have `projectRoot = null`
  (see [chat-sessions.md](chat-sessions.md)). Domains for the daemon must live
  on the global chain (`ANS_DOMAINS_DIR` or `~/.ans/domains/`); `ans domain`
  warns about project-only domains. Under the neutral cwd, the `ans_chat`
  missing-config hint names only the env vars and `~/.ans/config.toml`.
  Relative path env values (`HOME`, `USERPROFILE`, `ANS_DB_PATH`,
  `ANS_DOMAINS_DIR`, `ANS_PI_SESSION_DIR`, `ANS_MODEL_CACHE`, discovery/registry
  overrides) are resolved against the launch directory before switching cwd, so
  the process record, engine and domains agree on the same paths. Failure to
  create or protect the neutral directory stops daemon startup.
- **Port** — default `3001`. An explicit `--port <n>` whose port is taken fails
  with exit 1; when the default port is taken and no `--port` was given, the
  daemon binds an ephemeral port and publishes the actual address. Invalid
  port values remain usage errors (exit 2). The fallback assumes clients read
  the discovery file; a client still hard-coded to port 3001 needs an explicit
  fixed `--port`.
- **Auth** — the daemon always requires `Authorization: Bearer` on `/health`
  and `/mcp`. Priority is `ANS_MCP_KEY` (trimmed, non-empty) >
  `ANS_SERVER_TOKEN` (trimmed, non-empty) > `~/.ans/server-token`; a non-empty
  `ANS_MCP_KEY` strictly overrides the install token, while an empty or
  whitespace value counts as unset and falls back. Comparison is
  constant-time; a 401 returns
  `{ "error": { "code": -32001, "message": "Unauthorized" } }`. Standalone
  HTTP keeps its previous rule (optional `ANS_MCP_KEY`; anonymous `/health`
  when unset).
- **Request boundary** — Host and Origin must be loopback (`127.0.0.1`,
  `localhost`, `::1` / `[::1]`, with an optional port) and a non-loopback one
  gets 403 before auth; a missing Origin is a native client and is allowed.
  CORS reflects loopback Origins only (never `*`) and advertises
  `Authorization, Content-Type, x-ans-project, MCP-Protocol-Version`;
  `OPTIONS` returns 204 before auth. Auth runs before body parsing, the JSON
  body cap is 1 MiB (over the cap returns JSON 413, malformed JSON JSON 400),
  and a 500 returns a generic `Internal error` while the detailed, redacted
  reason goes to stderr.
- **Health** — daemon `GET /health` returns
  `{ status, server, version, buildId, commit, builtAt, pid, startedAt, instanceId, domain }`
  (the build fields come from `build-info.json`; unknown fields are `null`).
  Standalone `/health` keeps the three-field shape.
- **Process record** — the daemon registers one `entry=mcp` process row,
  records its build when stamped, and ends the row on exit. Registration
  failure only warns and the daemon keeps serving.
- **Client endpoint** — `ANS_MCP_URL` is explicit operator input and is not
  forced to loopback; pointing a client at a remote endpoint sends its bearer
  token to that server.
- **Trust boundary** — the daemon, the stdio bridge and the resident
  plugin service share one installation token and one store; processes of the
  same OS account are the trusted boundary. Other local OS accounts are
  blocked only by file permissions (best-effort) and the bearer, not by the
  `127.0.0.1` bind. `x-ans-project` only selects a workspace, not
  authorization, and `[recall].projects` is a cross-project read allowlist,
  not principal isolation. Multiple principals need separate stores, daemons
  and tokens, or OS/network isolation; a shared bearer only blocks
  unauthenticated callers.

### Thin stdio bridge (`--bridge`)

`ans-mcp --bridge` (or `ans mcp --bridge`, routed in-process by the product
launcher) speaks newline-delimited JSON-RPC on stdin/stdout for one host
session and forwards each request to the Active Domain's shared HTTP daemon
(`POST /mcp`). `--bridge` cannot be combined with `--transport`, `--daemon`,
or `--port` (exit 2).

- **Thin dependency boundary** — the entry dispatcher loads only the bridge
  module and Node-builtins-only store/kernel subpaths. It does not load the
  retrieval engine, SQLite (`better-sqlite3`), the MCP SDK, Express, provider
  SDKs, or pi-ai; it never opens the database or registers a `process_records`
  row (the shared daemon owns both).
- **Discovery, reuse, and on-demand spawn** — before each connection or
  reconnect, the bridge resolves the Active Domain (`ANS_DOMAIN`, including
  an explicit empty value, else `~/.ans/config.env`), reads
  `~/.ans/mcp/<domain>.json`, and probes `/health` with the read-only bearer
  (`ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token`, never minting a
  token file). A healthy daemon matching `instanceId`, `domain`, and `pid` is
  reused (including an older build that has not idle-exited yet). Otherwise
  the bridge spawns `ans-mcp --transport http --daemon` detached in
  `~/.ans/mcp-neutral` (anchoring any relative path env vars against the
  bridge's cwd first) and waits for `/health`. Repeated startup failures back
  off exponentially (500 ms up to 30 s, opening a 30 s circuit after 8
  attempts; 60 s of stable uptime resets the history) and return immediate
  errors while backed off.
- **Forwarding, workspace, and cancellation** — the bridge resolves the
  calling host's project root from its own `cwd` at startup and sends it as a
  percent-encoded `x-ans-project` header (omitted when `cwd` is not inside a
  project). It tracks the negotiated `MCP-Protocol-Version` (downgrading
  `2026-07-28` to `2025-11-25`) on non-initialize requests, and translates
  `notifications/cancelled` into aborting the matching in-flight HTTP fetch.
- **Exit and reconnect** — on stdin EOF, the bridge waits for in-flight
  work and stdout writes to drain and exits without killing the daemon. On
  `SIGINT` / `SIGTERM`, it flushes buffered stdout (up to 5 s) and exits
  immediately without waiting for in-flight requests or killing the daemon.
  If the daemon crashes or idle-exits, every pending request fails with an
  explicit JSON-RPC error and is never replayed automatically; the next
  request re-reads discovery and spawns a fresh daemon.

The engine lives for the whole process. DB handles open once, and the
current domain's provider set and `sources.weights` are fixed when the engine is
constructed. An existing domain TOML keeps hot-reloading its schema (URL
policy and vertical default). A domain created after startup is never picked
up. A different `ANS_DOMAIN` or provider set needs a process restart.

The user credential file is the exception: before every search the server
rereads it, compares a content fingerprint, and rebuilds only the search and
page-read provider instances when the keys, sources, anysearch endpoint, or file
fault changed. A search already in flight finishes on the generation it started
with. Provider constructors and the one stderr report are single-flight, so two
concurrent searches that notice the same edit rebuild once. `credentialSources`
and `providerBuildErrors` in a tool result describe that search's generation,
not whatever the latest edit produced.

Environment variables are still a startup snapshot: a changed
`ANYSEARCH_API_KEY` / `TAVILY_API_KEY` / `EXA_API_KEY` needs a process restart,
because the process cannot see its parent's later environment. So do
`ANS_DOMAIN` and `sources.enabled`. Only the credential file — and the
always-reread model configuration — changes without one.

## Tools

Five tools are registered by name, with input schemas sourced from the kernel
(`packages/kernel/src/tool-schemas.ts`). The table shows the shipped surface.

| Tool | Arguments | Behavior |
|------|-----------|----------|
| `search_web` | `query` (required); `mode` = `fast` (default) \| `index` \| `deep` \| `answer`; `verticalDomain`, `verticalSubDomain`, `verticalParams` | One search sent to the enabled providers at once. Results are fused (RRF) and filtered by the domain filter. `maxResults` is absent from the public schema: each provider adapter's own default (10 per provider) applies, and the tool shows the top 10 of the fused set while `totalResults` still reports the full count. |
| `research_web` | `question` (required); `depth` = `brief` (at most 1 round) \| `standard` (at most 2) \| `deep` (at most 3, default); same three vertical args | Round 1 sends `question` verbatim; each later round asks a new question, written by the configured `ANS_LLM_*` model (without one the call stops after round 1 — see [The next question](#the-next-question)). Dedupes URLs across rounds. The call stops early when a round brings no new URLs, the evidence is already enough, or there is no new question. Returns the merged result set (last 10 shown), the top 5 citations, and `rounds` — one report per readable round, each naming the query it sent. |
| `recall_memory` | `query` (required); `limit` (default 5, integer ≥ 1); `projectPaths` (optional: up to 10 absolute project roots the user listed under `[recall].projects` in their user config; anything else that is not the current workspace is refused); `expand` (optional: `rowid` required, plus `sectionId` one or an array, `offset`, `limitChars`) | FTS5 recall over the store-level research archive (the same range `query_knowledge` reads), with a time-sensitivity tag (QDF) and time decay. Each internal hit carries `url` (stored identity without a scheme, e.g. `example.com/guide`, not an openable link; null for knowledge rows), `fetchedAt` (row write time, ISO-8601, not the provider fetch time), `rank` (the recalling arm's score, lower is better: FTS is `freshness_factor(bm25(...))` and the vector arms are `-cosine`, so values compare only within one arm; null when the arm has no score: a page found only by its body, entity/relation hits, and knowledge rows found by a substring scan instead of the index), `hasContent` (true only for a page row with a body), and `sections` (up to 20 level-0 sections: `sectionId`, `headingPath`, `chars`, `startOffset`; empty when the row has no body or its sections were never built; `sectionsTotal` is the full count before truncation). When internal hits are short of `limit`, it also asks the local plugin server for the records indexed under this project. That fallback reads the per-request workspace (stdio: the host's working directory; HTTP: the host's `x-ans-project` request header, which must resolve to a real project root); `projectPaths` is the explicit cross-project choice, replaces that workspace, and each path must resolve to a real project root (Git root or `.ans/config.toml`) that is on the user's `[recall].projects` allowlist or is the current workspace. When the project cannot be identified, the server is down, or a request is refused, the result says so in `projectIndexNote` instead of borrowing another project's records. The result carries an `object` field when the query names a known entity: `{"status":"resolved","name":...}` when exactly one is named, or `{"status":"undetermined","candidates":[...]}` when a Chinese name and a Latin name both appear and nothing says whether they are the same object. In the undetermined case no knowledge row is returned: "cannot tell which object" is reported as such, never as "nothing found". |
| `query_knowledge` | `query` (required) | Dispatches through the current domain's `rag.adapter`. Only `fts` retrieves. `none` and `note` return an explicit empty result. An unknown adapter id falls back to `none` with a stderr warning (deduped within the server instance, so stateless HTTP can repeat it once per request). |
| `ans_chat` | `message` (required for chat); `sessionId` (optional); `operation` = `chat` (default) \| `consolidate`; `memoryIds`, `allowSingleEvidence`, `dryRun` (consolidate only) | Runs the `PiAgentRuntime` agent loop. Requires `ANS_LLM_PROVIDER` and `ANS_LLM_MODEL`. Missing configuration is an error result, not a successful-looking message. Returns a session handle (see below). In a domain declaring `[research]`, a chat that produced a research ledger ends with the tool-counted ledger line as the final text block and repeats the same numbers in `structuredContent.researchLedger`. With `operation = "consolidate"` it does not chat: it turns the materials selected by `sessionId` or `memoryIds` into long-term knowledge. See [Consolidation](#consolidation). |

`recall_memory` also reads a page back through `expand`; it ignores the call's required `query` and reads by `rowid`. Give the positive `rowid` of an internal hit and one or more `sectionId`s from that hit's `sections`; without `sectionId` it reads the first section. When several sections are requested, they are joined in the order requested, each behind its heading path. A section is returned whole when it fits the cap; `limitChars` lowers the cap, and a larger value is clamped to the expansion ceiling (the schema's `limitChars` description carries the current number). `offset` is a page-level character offset for continuing an unsplit long section, and when it is present `sectionId` is ignored. A cut answer ends with an ellipsis when the cap leaves room for one (a one-character cap returns one body character instead, so the next read advances) and reports `hasMore`, `nextOffset` and `truncatedBy` (`limit_chars` when the caller's cap cut it, `oversized_section` when the expansion ceiling did); pass `nextOffset` back as `offset` to keep reading. A read that ends exactly on a section boundary reports `hasMore` with `truncatedBy: null` — the next section is waiting, but no character was dropped. The result carries `rowid`, `role` (the section heading path, joined by ` | ` when several sections were requested), `url` (stored identity, like a recall hit), `fetchedAt`, `trust: "untrusted_web"`, `totalChars`, `offset`, `returnedChars`, `hasMore`, `nextOffset`, `truncatedBy` and `text`. Expansion is a local read: it re-runs `sanitizeText` on the returned slice, records one `memory.expand` observation event, and spends no budgeted `calls`. A failure is an `isError: true` result whose JSON names `error`: `no_content` (the row has no body), `offset_out_of_range`, `knowledge_row` (negative `rowid`), `section_not_found`, or `not_found`. Only a live row expands: an archived, quarantined, expired or superseded page answers `not_found`, the same rows recall hides. The section list is the source of truth for which ids exist.

The project the `recall_memory` fallback reads comes from the transport. stdio
inherits the host's workspace working directory. A long-running HTTP server has
no per-request workspace of its own, so a host that drives the tools over HTTP
names its project out of band in the `x-ans-project` request header; the server
treats a usable header (an absolute path that resolves to a project root) as the
current project. A missing header, a relative path, or a directory with no
`.git` and no `.ans/config.toml` above it all mean "no workspace": the result
reports the project index as unavailable and never falls back to the server's
own working directory. The dsh adapter is that host — it sends its workspace in
`x-ans-project` instead of stuffing it into `projectPaths`. The header is read
by the ans-mcp release that introduced it; an older ans-mcp ignores it, so
update the dsh adapter and the ans-mcp server together. The project index is
never widened on its own.

The cross-project list lives only in the user-level `config.toml`
(`~/.ans/config.toml`) under `[recall].projects`:

```toml
[recall]
projects = ["D:/Aworker/anysearch-cli", "D:/notes"]
```

The reader keeps at most 200 entries (the per-call limit of 10 is separate);
entries over that cap are ignored with one aggregate note, while invalid entries
are still named one by one. Every `recall_memory` call that names `projectPaths`
rereads it, so an edit takes effect on the next call with no restart. A project's own `.ans/config.toml` is
never consulted, even when it contains a `[recall]` table: a repository can be
committed by someone else and must not grant itself a read. A missing file is
an empty list; a file that cannot be read or parsed is also an empty list, and
`projectIndexNote` says why (fail closed, never open). Config diagnostics start
with `[config]`, and can appear beside successful hits when another entry still
works. An entry that is not an absolute path is skipped and named while the
remaining entries still apply. The list names project roots; an entry that is a
subdirectory does not grant its parent. The current workspace — stdio's cwd or
the `x-ans-project` header — is always allowed and is not a cross-project read.
Each requested path resolves to its nearest project root before comparison, so
a path inside the current workspace is a current-workspace read rather than a
new grant. Comparison is equality after `realpath`/canonicalization (`samePath`),
never a prefix match: symlinks, `..`, Windows short names and case variants, and
siblings such as `/allowed-evil` cannot borrow `/allowed`. The MCP schema
rejects more than 10 paths before the handler runs; duplicate paths are merged
by the runtime, which repeats the 10-path check for direct callers. A path outside the
list refuses the whole project-index fallback (no partial project results) with
the stable code `project_not_allowlisted`; the wording does not distinguish
"exists but is not listed" from "does not exist". Each explicit cross-project
attempt records one audit event on the
recall's existing observation row, even when internal hits already fill the
limit and the project index is not queried (`project_index.recall`: allowed or denied,
requested paths, the resolved roots when allowed, the first failing path when
denied, and whether the allowlist or the current workspace decided). The
plugin server's token is still the local boundary; this list decides only
whether the model may name a project, not whether the OS lets it read.

Vertical routing (`verticalDomain` / `verticalSubDomain` / `verticalParams`)
replaces the domain TOML `sources.vertical` default wholesale. It is never
deep-merged. Only providers that declare `verticalDomainSupported` receive the
wire fields. The others are named in the `retrieval.vertical.pre` audit
event's degraded list. That is a lost hint, never an abstain. For AnySearch's
real-time general route, pass `verticalDomain: "general"` with
`verticalSubDomain: "general.realtime"` and no `verticalParams`; use it only
for breaking/live/recent-days-or-weeks general web queries, not for
historical, evergreen, or non-breaking searches. See
[vertical-domains.md](vertical-domains.md) for the vocabulary snapshot.

`mode = "answer"` asks the provider for a generated answer. It is never
synthesized locally. AnySearch degrades an `answer` request to a plain
search. Exa and Tavily support it — Exa only on its keyed REST arm, since the
free-quota arm has no answer capability. Provider answers are real fields,
not local synthesis: `answers` carries the text, and `providerAnswers`
carries `{provider, text, verified: false, citations?}`. When no provider
supports answer mode, `answersAvailable` is `false`.

### The next question

`research_web` does not make up its own follow-up. After a round it asks the
model this host is configured with — the same layered config `ans_chat` reads
(`ANS_LLM_PROVIDER` + `ANS_LLM_MODEL`, plus a key) — for one search sentence,
showing the original question, the query just sent, every query already asked
and that round's results. The prompt and the parse live in the kernel
(`buildNextQueryPrompt` / `parseNextQuery` in `packages/kernel/src/research-next-query.ts`);
the session lives here.

The call is bounded and cheap by construction: 3 seconds for the model call
(and the same 3-second cap on the one-time session build, so a hung build costs
the first round at most 6 seconds), one sentence, cut at 200 characters, quotes
and line breaks off. Any failure ends the research call
after the round it already has — no provider or model configured, a missing
key, `ANS_LLM_BASE_URL` without `ANS_LLM_API`, a session that cannot be built, a
timeout, an empty reply, or a sentence already asked. A half configuration —
one of provider, model or key present — leaves one redacted line on stderr
naming the missing piece (the store's own sentence when a file or layer is
half-written), once per gap per process; a machine with no model at all stays
quiet. The merged results are returned as usual; the model never gets to fail the
search. The session is a
one-shot build per research call and does not enter `ans_chat`'s client cache,
and the call is not charged to the task budget (see Known limits in
`CHANGELOG.md`).

### Result shape

Every tool returns MCP `content: [{type:"text", ...}]`. Search results are a
pretty-printed JSON document in that text block. Always present: `query`,
`totalResults` (the full fused count), `showing` (how many made it into
`results`, at most 10), `results`, `answers`, `answersAvailable`,
`providerAnswers`, `providersQueried`, `providersCancelled`, `partial`,
`deadlineMs`, `providerElapsedMs`, `credentialSources`, `attribution` (null when
the search carried none), `abstain` (null when the run did not abstain),
`outcome`, `vertical` (null when no vertical was routed), and `rounds` (one
report for `search_web`; see below). When the data
exists it also carries `sufficiency` and the provider-failure fields
(`providersFailed`, `providerErrorClasses`, `providerErrorHints`,
`providerBuildErrors`). It carries `outcome`
and, when set, the `abstain` marker, so a text-only reader gets the same verdict. For `search_web`,
`structuredContent` is the same report serialized a second time: it carries
the page of results (`query`, `totalResults`, `showing`, `results` — at most
10), the answers (`answers`, `answersAvailable`, `providerAnswers`), the
routed `vertical`, and all the metadata the text half has (the `sufficiency`
verdict, attribution, abstain, outcome, which arms were asked and which were
cut off, whether that left the pool short (`partial`) and the wait budget the
call ran on (`deadlineMs`), how long each answered arm took, and the
provider-failure fields). Both halves come from one report value through
`serializeSearchReport`; the only allowed difference is the serializer's null
placeholder table — the text half writes `abstain`, `attribution` and
`vertical` as `null` when absent, the structured half leaves them out. A new
report field appears in both halves because `serializeSearchReport` writes it.

Both web tools also carry `rounds`: one small report per round whose arm lists
could be read. `search_web` has exactly one item; `research_web` has one per
readable round. A round cut off by the caller before its arm lists are read, or
one whose arm lists are unreadable, gets no item — the call-level `interrupted`
or `armStateUnknown` names it instead. `research_web` also carries
`roundsStarted`, the number of rounds that actually ran (an aborted or
unreadable round counts there but has no item in `rounds`). Each item
carries `round` (1-based), `query` (the sentence that round actually sent,
verbatim), `arms` (`queried`, `answered`, `failed`, `cancelled`,
`buildErrors`), that round's own
`failures` (provider, error class, retry-after, hint), `errorClasses` when the
engine wrote them, `timing` (`elapsedMs`, `providerElapsedMs`), `outcome`, and
`sufficiency` / `abstain` / `attribution` when that round set them. On
`research_web`, a round's `attribution` is re-derived over the same returned
`results` array as the call-level one, so its `sourceKey` always indexes a row
the caller received. The top level still describes the whole call: its
`providersQueried`, `providersCancelled`, `providerElapsedMs` and `sufficiency`
keep the last readable round's window, `abstain` is that round's marker,
`attribution` is the call-level report re-derived over the returned page,
`providersFailed` and `providerErrorClasses` are the union across rounds, and
`partial` covers the call. Both halves carry the same `rounds` array. The
serializer's null placeholder table applies only at the top level, so a round
omits a marker it does not have in both halves.
`research_web` still assembles its other fields in the tool and its `citations`
stay in the text half until its own report migration.

`providersQueried`, `providersCancelled` and
`providersFailed` are required on the envelope metadata, empty arrays included:
a host that implements `RetrieverPort` itself must write all three. The two
generation fields and the budget (`deadlineMs`) are optional on a host-written
envelope: when a custom `RetrieverPort` omits `credentialSources`,
`providerBuildErrors` or `deadlineMs`, report assembly reads the host's own
values instead — the engine's startup generation for the two credential fields,
and the budget `reportedDeadlineMs` reports for the deadline. A complete
envelope therefore replays into a report without a live engine. For a host that
never refreshes, the startup generation is not a per-search snapshot; the
built-in engine always writes all three fields. Both tools
fail the call with `retriever envelope metadata missing <field>` when a list is
absent, or `retriever envelope metadata malformed: <field> must be a string[] of
provider ids` when one is present but unusable — both name the caller and round
in a trailing parenthesis (`… missing providersFailed (research_web round 2)`) —
rather than
reading an absent list as "no arm" — `providersFailed` is what names an outage,
and `providersCancelled` is what sets `partial`. `research_web` reads the lists
once per round: a round whose lists cannot be read is not read as "no arm" and
does not throw the call away — its own results are merged, the call stops there,
and both halves carry `armStateUnknown: { round, message }` beside the earlier
rounds' results. A call in that state leaves `partial` out of both halves
instead of writing `false`, because `false` would read as a complete pool and
the unreadable round is exactly the one that could not say. Only the last round
whose arm lists were readable supplies `sufficiency`, `abstain`, `attribution`,
`outcome`, `providersQueried`, `providersCancelled` and `providerElapsedMs`, so
every one of them describes the same round. `credentialSources` and
`providerBuildErrors` instead follow the last round that actually ran — even
when its arm lists were unreadable or the caller aborted it — because those two
describe the keys the round used, not its arm accounting. When nothing was
merged at all, the call fails closed and the error text names the round. The
credential record (`credentialSources`) is deliberately written into both
halves, because hosts split on
which half reaches the model — a fact placed in only one of them is invisible to
the other (see "Credential sources travel with every successful result — in both
halves" below). When a
task was registered, `search_web` and
`research_web` also put `closeout` here (see
[Search and research tasks](#search-and-research-tasks-304)). `ans_chat`
returns the answer text plus, when
a handle exists, a `{"sessionId": "..."}` text block and
`structuredContent.sessionId`. When the domain declares `[research]`, a final
text block carries the tool-counted ledger line and the same object lands in
`structuredContent.researchLedger`; the `sessionId` block is then second-to-last.
Alongside the handle it reports what the run spent:

| Key | Meaning |
|-----|---------|
| `usage.run` | Calls, input/output tokens, cache reads/writes, total, `costUsd` with its `costSource`, PI compaction calls/tokens/cost, and a `missing[]` list naming every dimension the provider never reported. `costSource` is `provider` (the server sent the price), `estimated` (pi-ai's local rate card computed it), `mixed` (part of the total was server-priced and part estimated), or `unknown`. Nothing unknown is rendered as free. |
| `usage.memorySummary` | The same ledger shape for the memory pipeline's own summary calls, or `null` when no pipeline is wired. Same `costSource` rule: a summary price pi-ai computed from its rate card is `estimated`, not provider-sent. |
| `context` | PI's own view of the window: `{tokens, window, percent}`. `window` is the window the session actually runs with, so a declared `ANS_LLM_CONTEXT_WINDOW` is verifiable here. |
| `toolCalls` | Per-tool call counts for this run. Search work is counted here, apart from model usage. |
| `researchLedger` | Only when the domain declares `[research]`: `{searches, queries, pagesRead, pageCap, hosts, failed}` counted by the tool, the same numbers the final text line prints. `pageCap` is `null` when the domain has no `fetch` tool; the line prints `n/a` instead of a fake zero. Unarmed domains never carry the key. |

A broken user credential file is reported here too (#538): the same
`{kind, errno?, notice}` record as the search tools, in
`structuredContent.credentialFileFault`, and the same sentence in the text
block (leading a success answer, after the reason on an error). It sits at the
top level because `ans_chat` never resolves search arms and so has no
`credentialSources` to nest under. It is present whether or not another source
supplied the model key: `ANS_LLM_API_KEY` keeping the call working does not
prove the file is healthy. With no fault neither half changes. Missing
`provider`/`model` stays a bare error result (#204), with the sentence appended
to its text. The same wrapper covers every branch that returns a result, so a
usage error, a budget stop or a cancellation carries the sentence; where the
result has a structured half, the record rides it too. For the classification,
the no-path rule and the generation semantics see
"A credential file that exists but cannot be used says so" under Rules behind
the table.

### Consolidation

`ans_chat` with `operation = "consolidate"` runs the same consolidation path as
the `ans consolidate` CLI command. The two share the scope rule, the summarize
prompt, the fidelity gate and the usage accounting, so they cannot drift apart.

The scope is required. `memoryIds` selects exactly those stored materials;
`sessionId` selects one session's materials. Both may be given, but the list is
the scope: the session does not widen it. With neither, the call is rejected and
nothing is consolidated — there is no fallback to the whole archive, because a
forgotten argument and "everything" would otherwise be indistinguishable. An
empty `memoryIds` list, a non-positive id, or a `sessionId` that is not 1..128
visible ASCII characters is an error.

`dryRun: true` runs the same path inside a transaction that is rolled back:
no knowledge, no material state, no version relation and no summary change is
saved. The model can still be called and does cost money. The preview describes
the state read at that moment; a concurrent write before an apply can make the
apply differ.

`allowSingleEvidence: true` lets ONE selected material correct an existing
knowledge row even though it cannot pass the batch threshold. A lone material
may only correct existing knowledge, never create a new long-term conclusion.
Every automatic replacement — single-evidence or batch — passes two checks:
first the correction relationship (same object, matter, scope and time, and
evidence reliable enough on its own, plus an explicit `correction` relation;
a negation word, a newer date, overall similarity or a self-declared "official"
source is not sufficient), then the final content (every statement supported,
and every old fact the correction did not replace still present).

A missing checker is a refusal, not a lenient pass: without the relationship
check the material writes nothing, and without the final-content check the
replacement is withheld as incomplete. A refused correction is a normal result:
the old knowledge stays live and `verifyDetails` hands back the old content, the
candidate, its sources, the check's verdict and what to look into next. When
the merge fails, comes back empty or the final check fails, the replacement is
withheld, the result is `isError: true` with `correctionsIncomplete` and the
previous knowledge stays live.

A landed correction replaces only the corrected fact: the closed row and its
materials keep an explicit `superseded_by` link to the new row, so the old
versions stay queryable while leaving current-fact recall. The kept facts
remain retrievable through keyword search over the knowledge rows, which does
not depend on embeddings — a preserved fact must not disappear just because
no vector can be computed. Materials whose facts were all replaced do not
form a new knowledge row when consolidated again (`supersededClusterSkipped`);
they stay readable as history.

Evidence entries, conflict details and rebuilt summary text render the archive's
URL identity (`host/path`, no scheme) because `retrieval_results.url` is the
deduplication key, not a display link. The `search_web` / `research_web` result
shape is unchanged.

#### Cross-language objects

A company written in Chinese and in Latin letters is one object even though
the two names share no characters. Character similarity is 0 for such a pair,
so consolidation identifies the object from evidence instead:

- the material states the mapping itself (`Acme（甲公司）`) — applied at once, <!-- docs-hygiene:allow-cjk -->
  no model call;
- an operator declared it (`ans entity alias Acme 甲公司`) — applied at once; <!-- docs-hygiene:allow-cjk -->
- a model proposed it — queued in `ans entity aliases --pending`, and applied
  only after `ans entity review keep <id>`.

Materials are then clustered by the object, not by their source URL, so the
Chinese and English pages about one company reach one summarizer call and can
correct the same knowledge row. The report counts the three outcomes as
`crossScriptDeclared`, `crossScriptProposed` and `crossScriptUndetermined`.

A pair the evidence does not settle stays undetermined: the material is stored
with the `entity_unresolved` mark, takes part in no recall path, and is listed
by `ans entity unresolved` until a human answers `keep` or `drop`. The alias
records carry their reason (`detail.evidence`) and can be undone with
`ans entity unmerge <id>`, which puts lookups back to their previous state.

The result reports the scope it really used, not the one the caller thinks it
passed:

| Key | Meaning |
|-----|---------|
| `scope.by` | `memory` (the explicit list), `session` (one session's materials), or `archive` (internal only; no product surface can request it). |
| `scope.materialsRead` / `scope.requestedMaterials` | Rows actually read after the archived/quarantined/no-entity filters, and how many the caller asked for. |
| `scope.sessionIdNotApplied` | `true` when a `sessionId` accompanied `memoryIds` and was therefore not the scope. |
| `counts` | `add`, `update`, `skip` (no-op reruns), `conflict` (the fidelity gate refused a claim), `failure` (no summary available), `budgetRejected`, `verifyRejected` (the correction check refused: different fact, unreliable evidence, a missing `correction` relation, or unclear), `correctionsIncomplete` (a merge, re-judge or final check was withheld or faulted; the result is then `isError: true` and the previous knowledge stays live), `supersededClusterSkipped` (a cluster whose materials were all replaced already, so no new knowledge was created from them), `duplicateMaterialSkipped` (live rows dropped because another live row carried the same exact URL; one page fetched three times is one material, not three), `unresolvedConflicts` (a concurrent session replaced the same knowledge first and this run's correction did not land — both sides' evidence is in `structuredContent.report.conflictDetails`, the result is `isError: true`, and nothing is deleted), `resolvedCollisions` (collisions resolved after one re-read + re-judge: the correction was already applied — no new version — or it was re-merged onto the latest version; details in `structuredContent.report.resolvedCollisions`). The `counts` summary does not include every skip: a single-evidence cluster with no existing knowledge to correct increments `structuredContent.report.singleEvidenceSkipped`, not a field in `counts`. Do not treat these counters as mutually exclusive or exhaustive. |
| `materialReport` | Diagnostics about the material feed and the quote contract, kept out of `counts` because none of them is a writable outcome and one is a constant: `clusterTokenBudget` (the per-cluster cap, 24,000), `clustersOverBudget` (clusters whose material block had to be planned by section), `quotesMissing` (replies that carried no usable `<quotes>` at all — the block was empty, missing, or unreadable), `quotesMalformed` (replies that ignored the `<quotes>` + `<conclusion>` shape: the conclusion comes from the reply's own prose or a complete `<conclusion>` block, a closed `<quotes>` block is still reported, and a reply that only quoted keeps no conclusion; independent of `quotesMissing`, because such a reply can still carry a readable quote block — so one cluster can be counted in both, and the two must not be added up as a cluster count), `noConclusion` (the model answered but gave no conclusion, so nothing was written — not a model failure, so `llmUnavailable` does not count it), `quotesReported` and `materialsReported` (how many entries `report.quotes` and `report.materialsFed` carry). When a cluster supplied no quotes at all, the correction judges read the material text the run fed instead of nothing, so such a cluster is not turned into an automatic refusal; quotes that do not appear in that text are treated the same way, so a model cannot supply its own evidence. Read them separately and never add them to `counts`; `quotesMissing`, `quotesMalformed` and `noConclusion` count per cluster and can overlap, so their sum is not a cluster count. The text half lists up to 20 materials, the ones that need attention first, then says how many were left out; the complete list is always in `report.materialsFed`. |
| `usage` | The same honest ledger the chat path uses, with these consolidation-specific bases: `not-called`, `unknown`, `price-estimate`, `provider-reported`, `mixed`. `missing[]` names every dimension that never arrived. A custom endpoint's zero price table reports `unknown`; its `costUsd` of 0 is not a claim of a free run. A call that reported no usage still books its reserved estimate against the cap, so a silent provider cannot slip past a budget. |
| `budgetUnmetered` | Present when the run could not be metered. With a registered task, the run bills that task whenever the Active Domain declares `[budget]`; the materials' provenance does not matter, so a memory list and materials from several chats are metered the same way. This field appears only on the fallback path (no task registered): a memory-list scope has no owning session to charge, several session owners cannot share one run's spend, the domain declares no `[budget]` caps, or the budget row/caps could not be registered. `budgetUnmeteredReason` names which. A `sessionId` given alongside `memoryIds` is echoed but never billed. |

Consolidation is triggered explicitly by the user or the host agent. There is no
background consolidation loop.

## `isError` vs empty vs abstain

The server follows the MCP rule that an execution failure is an
`isError: true` *result*, while a protocol fault stays a JSON-RPC error.

| Case | `isError` | `structuredContent` |
|------|-----------|---------------------|
| Handler exception (the SDK turns an uncaught throw into an `isError` result); vertical-guard rejection (`verticalSubDomain`/`verticalParams` without `verticalDomain`); `ans_chat` runtime error or missing LLM configuration | `true` | absent — text content only |
| `ans_chat` stopped by its own task budget (refused, or declared but not established) | `true` | `operation`, `errorKind` (`budget-rejected` / `budget-not-established`), `budget`, optional `taskId`, `usage`; plus `closeout` when a task was registered, and `credentialFileFault` when the user credential file is broken — see [Budget stops in `ans_chat`](#budget-stops-in-ans_chat-303) |
| `search_web` / `research_web` stopped by their task budget (refused, or declared but not established) | `true` | `operation` (the tool name), `errorKind`, `budget`, optional `taskId`, plus `closeout` when a task was registered — see [Search and research tasks](#search-and-research-tasks-304) |
| Any tool call refused because an upgrade paused new tasks (`ans upgrade wait`) | `true` | `operation` (the tool name), `errorKind: "upgrade-in-progress"`, `upgrade: { admitted: false, gate }`; **no** `taskId` and **no** `closeout` — nothing ran, so nothing is left open — see [Upgrade preflight](#upgrade-preflight-309) |
| `ans_chat operation=consolidate` did not finish: this run's budget refused a call, a correction was withheld (merge, re-judge, or final check), a concurrent conflict stayed unresolved, or the model was unavailable or gave no conclusion while nothing was written | `true` | the full report (`operation`, `scope`, `counts`, `materialReport`, `usage`) — the work that did happen is still reported |
| Invalid tool arguments: empty `query`/`message`, unknown property, wrong type (schema validation) | `true` | absent — `Input validation error` text |
| Zero results, and the failure rule below holds (`failed`) | `true` | absent — text names `providersFailed`, their error classes, and the plain-language remedy |
| Successful search / research with results (`answer`; on `research_web` this is the call's verdict — when merged results are in hand it is `answer` whatever the last round said; with none, the last round's verdict, except that `failed` reads `empty` when an arm answered earlier) | absent (success) | `outcome`, `providersQueried`, `providersCancelled`, `partial`, `deadlineMs`, `providerElapsedMs`, `credentialSources`, `rounds`, plus sufficiency / attribution when present; `interrupted: true` when the caller aborted |
| Search returned zero hits, at least one provider answered, no arm was cancelled, and the abstain rule below does not hold (`empty`) | absent (success) | `outcome`, `credentialSources`, `providersQueried`, `providersCancelled`, `partial` (false only when no round was cut), `deadlineMs`, `providerElapsedMs`, `rounds`; no `abstain` marker |
| Some arms were cut off, nothing came back, and not every queried arm failed (`cancelled`) | absent (success) | `outcome` (null on `research_web` when the caller aborted before any round finished), `providersQueried`, `providersCancelled`, `partial`, `deadlineMs`, `providerElapsedMs`, `credentialSources`, `rounds`, `interrupted: true` — nothing came back, whether the caller aborted or the engine's deadline cut the arms; plus `providersFailed` and the error-class fields when another arm also failed |
| Abstain (`abstain`): the domain policy is active, zero results survive, at least one provider answered, no arm was cancelled, and either the gate dropped arrivals or every queried arm answered with nothing and none failed | absent (success) | `outcome`, `abstain: {abstain: true, reason: "domain_filter_empty"\|"domain_filter_denied"\|"domain_filter_blocked", domain?, preFiltered, postFiltered, gate: "pre"\|"post"}`, plus `providersQueried`, `providersCancelled`, `partial` (false only when no round was cut), `deadlineMs`, `providerElapsedMs`, `credentialSources`, `rounds`. `domain_filter_denied` means the denylist dropped every arrival (a deny-only policy, or a mixed policy where every drop was a deny match); `domain_filter_blocked` means the gate cannot attribute every drop to one list (both lists contributed, or a URL did not parse); `domain_filter_empty` covers the allow-list case (and a deny-only policy where nothing arrived) |
| Partial provider failure with ≥ 1 provider answering | absent (success) | `outcome`, `providersFailed`, `providerErrorClasses`, `providerErrorHints`, `providerBuildErrors`, `providersQueried`, `providersCancelled`, `partial`, `deadlineMs`, `providerElapsedMs`, `credentialSources`, `rounds` |

| `recall_memory` finds nothing; `query_knowledge` has `adapter = "none"`/`"note"` | absent (success) | absent — explicit empty result |
| `recall_memory`'s `expand` fails (`no_content`, `offset_out_of_range`, `knowledge_row`, `section_not_found`, `not_found`) | `true` | absent — text is a bare JSON object (`rowid`, `error`, optional `totalChars`/`sectionIds`, `message`), with no `<tool> error: ` prefix |
| Protocol fault: unknown tool, malformed JSON-RPC frame | JSON-RPC error | n/a |

Every `credentialSources` in the success rows above may itself carry
`credentialFileFault` when the user credential file exists but cannot be used;
the credential rules below describe it.

Every successful `search_web` row also carries the same page of results in
`structuredContent` as in the text half — `query`, `totalResults`, `showing`,
`results` (at most 10), `answers`, `answersAvailable`, `providerAnswers`, and
`vertical` when one was routed. Both web tools carry the same `rounds` array in
both halves; `research_web` also carries `roundsStarted` in both. The rows below
name the verdict and failure
fields; the page is described under [Result shape](#result-shape).

Rules behind the table:

- **Error results carry no `structuredContent`.** The error channel and the
  output schema stay separate. Error text names the tool and says what to
  do: search paths and recall's search branch prefix `<tool> error: `, while
  `ans_chat`'s missing-configuration branch starts `ans_chat: `. The documented
  exceptions are different kinds of block:
  - a budget stop carries `errorKind`/`budget` (and its task `closeout`),
    because it has to be distinguishable from an upstream failure without
    matching on text (#303). `errorKind` is a classification, not an output
    schema;
  - an upgrade refusal carries `errorKind: "upgrade-in-progress"` for the same
    reason: it is a pause, not a failure, so a host must not retry it blindly;
  - `ans_chat`'s summary-rebuild report (#264) is an error that carries
    `summaryRebuilds`. It is left exactly as it is — no task `closeout` is mixed
    into it, so a client parsing that error sees the same shape as before;
  - an armed `[research]` `ans_chat` turn that produced a ledger (failed,
    interrupted or budget-stopped after the runtime started) carries
    `researchLedger` in `structuredContent` even when `isError: true`, alongside
    the ledger line in its final text block (#1001). Ledger-less errors — unarmed
    turns and pre-runtime stops such as `domain-stopped` — stay bare;
  - `recall_memory`'s `expand` branch sends a bare JSON object, because the
    caller parses `rowid`/`error` to correct the next read; the expand paragraph
    above lists its fields.
- **Empty is not error; an outage is.** For a search that actually queried
  providers, `search_web` returns an error when every queried provider is in
  `providersFailed`. `research_web` returns an error when the last completed
  round's every queried arm failed and no provider answered in any round. Every other zero-result result is a
  success, and `structuredContent.outcome` names which one it is: `empty` (at
  least one provider answered and the abstain rule below does not hold),
  `abstain` (the rule below), or `cancelled` (nothing came back and an arm was
  cancelled). A successful search with results is `answer`.
- **Cancelled providers are neither failures nor outages.** A cancelled
  provider is recorded as `providersCancelled` in the engine metadata, and
  both search tools report it: the content JSON and `structuredContent` carry
  `providersCancelled` beside `providersQueried`, so an arm that was asked and
  then cut off cannot be read as an arm that never ran. The same two halves
  carry `partial` and `deadlineMs` (the budget each fanout runs with), so a host
  can tell a shortened pool from a complete one without matching on text. One
  case leaves `partial` out on purpose: a `research_web` call whose
  `armStateUnknown` is set (see above) — `false` there would claim a pool nobody
  read. `search_web` reads `partial` off its one fanout;
  `research_web` reads it off the whole call — any completed round that was cut
  makes the merged pool short, so `partial` is true even when the last round
  came back whole — and it is false when no round completed. `deadlineMs` is a
  per-round budget (8s by default on MCP), not a cap on the call: a multi-round
  `research_web` call can wait up to the round count times that long (up to 24s
  for 3-round `deep`). `search_web` takes it from the fanout's envelope record
  (the budget that fanout actually ran with); `research_web` takes it from
  `reportedDeadlineMs` — the wrapper retriever's own timer when it reports one,
  otherwise the engine's per-round budget — because its `rounds[]` entries carry
  no budget of their own, so a wrapper retriever can make the two tools name
  different numbers. Zero queried
  providers is not an outage, and a cancelled provider never counts as an
  answered one, so a search with any cancelled arm cannot abstain: when nothing
  came back the verdict is `cancelled` — or `failed` when every queried arm failed — never a
  refusal.
  `search_web` reports `providersCancelled` for the one fanout it ran;
  `research_web` keeps the arm list last-round only and never unions rounds,
  while its `partial` covers the call. Each readable round's `rounds[]` entry
  carries that round's own arms, so a reader can compare a round against the
  call-level window without re-deriving it. Its failure fields keep the other scale
  on purpose:
  `providersFailed` and `providerErrorClasses` are a union across rounds,
  because an arm that failed in any round degraded the run. The two lists
  answer different questions, so one arm can appear in both — failed in one
  round, cut off in another — and that is not a contradiction. A round the caller's cancellation cut short contributes nothing to
  either — that round's results are dropped too (#209: cancellation is not a
  completed search). When nothing came back and an arm was cut off, `search_web`
  is `cancelled` — and `research_web` leaves `outcome` null when the caller
  aborted before any round finished — with `interrupted: true` saying it
  stopped with nothing to show, whether the caller aborted or the engine's own
  deadline cut the arms. A caller abort also sets it while results are in hand.
  On `research_web`, `interrupted` follows the call's verdict, like the arm
  lists: an earlier round's cancellation is not carried across rounds.
  On `search_web`, a caller cancellation that cuts every arm off leaves
  `providersCancelled === providersQueried`; the result is still a success,
  never an outage.
- **Per-arm timing is each arm's own time, not one shared stopwatch.**
  `providerElapsedMs` maps each provider id that answered to that arm's
  elapsed milliseconds: the provider's own report where it gives one, the wall
  clock measured around the call everywhere else. Same unit, but not the same
  measurement — read it arm by arm, never as a cross-provider ranking. Within one search, a cut or failed arm has no key —
  it has no real duration, and its state already rides `providersCancelled` /
  `providersFailed`; absent is not the same as `0`. A successful result always
  carries the field (an empty object when no arm answered) in both the content
  JSON and `structuredContent`; an error result does not carry it (a provider
  failure has no `structuredContent`, and the budget / upgrade / domain stops
  carry their own record instead). `research_web` reports its last completed round's
  table, never a union across rounds — the same window its `providersQueried` /
  `providersCancelled` describe, while `providersFailed` stays the separate
  union across rounds. Each `rounds[]` entry carries its own
  `timing.providerElapsedMs`, so per-round timing is readable without guessing
  which round the call-level table came from.
- **Partial failures come with the successful result.** `providersFailed`,
  `providerErrorClasses` (`transient` / `permanent-auth` /
  `quota-exhausted` / `free-quota-exhausted` / `permanent-protocol` /
  `session-expired` / `unknown`),
  `providerErrorHints` and construction-time `providerBuildErrors` appear in
  both the content JSON and `structuredContent`.
- **Credential sources travel with every successful result — in both halves.**
  `credentialSources` is the engine's own record of where each search arm's key
  came from — `env`, `user`, or `none` — never a key value. It rides the
  content JSON and `structuredContent` alike, because hosts split on which half
  reaches the model (some read only the text block, some only the structured
  one), so a field in one half is invisible to the other. The engine writes
  every search arm on every result, keyless or not: `none` means no key is
  configured for that arm (absent, empty, and whitespace-only all read as
  none), so a reader never has to infer a missing key from a missing field.
  `status: "resolved"` says the resolution ran, never that a key was found, and
  `none` is not a claim that the arm sits idle — all three search on the
  provider's free quota without a key (Exa switches to its own MCP endpoint).
  Whether an arm was *built* is a different question, answered by
  `providerBuildErrors`: a key that cannot be used fails construction there,
  and the record calls it a credential fault without quoting the key. A
  missing key never shows up as a build failure — that arm runs on the free
  quota. It is the same object `ans search --json` emits, so the surfaces
  cannot disagree. Page-read construction failures never enter this record;
  they appear only as a `fetch provider … construction failed` stderr line.
  An engine built without a credential seam reports `null` in both halves.
  Error results do not carry it.
- **A credential file that exists but cannot be used says so.**
  `credentialSources.credentialFileFault` is present only in that case, and it
  carries `kind` (`unreadable` / `not-json` / `invalid-structure` / `invalid-record` /
  `unknown`),
  an `errno` when it was a read failure, and one `notice` sentence built from
  the kind by `CREDENTIAL_FILE_HINTS` in
  `packages/kernel/src/credential-file-notice.ts` — the same "one table, not
  one per host" rule as the error hints. `unknown` means a public
  `searchCredentials` seam reported a kind this build does not recognize; the
  record then carries the generic sentence. A code outside the errno set is
  dropped rather than forwarded, so the record stays inside both closed sets.
  `kind` and `errno` are the machine contract; `notice` is wording for people,
  so a host must not branch on its text. The table holds templates
  (`unreadable` fills `{errno}` and `{remedy}`); `credentialFileNotice()`
  produces the final sentence. Absent means
  nobody reported a fault: a healthy file, no file at all, or a seam that never
  read one. It never carries the path or a copy of the raw error sentence,
  which can quote the file. `providerBuildErrors` does not cover this case: a
  broken file never makes an arm fail construction, so `none` plus an empty
  build record used to read exactly like "never configured". The record
  describes the credential generation that fanout used: a running MCP server
  rereads the file before every search, so a repair shows up on the next
  search and the notice says so. The CLI `ans chat` is the exception: it keeps
  the parse it took at session start, so a file edit takes effect on the next
  `ans chat`. The raw sentence for the same fault (path,
  line/column) is written to stderr when a generation is built; `stderr` is
  outside the protocol, and a client may capture, forward or drop it, so a host
  cannot be expected to read it — which is why the record carries the fact
  itself. `ans_chat` publishes the same record top-level as
  `structuredContent.credentialFileFault` (#538); its model key is resolved per
  call, and its search arms now reread the file through the same engine.
- **An error class carries its remedy.** The class is a machine tag; a reader
  cannot tell from `quota-exhausted` what to do about it. Each class has at
  most one plain sentence, and `PROVIDER_ERROR_HINTS` in
  `packages/kernel/src/provider-error-hints.ts` is the only place that wording
  is written down — read it there rather than in a copy (`ans search` prints
  the same sentences under its `Providers failed` line). A sentence may carry
  one `{wait}` slot: `free-quota-exhausted` fills it with the arm's
  retry-after (`wait 30 seconds`) or with `a moment` when the upstream gave
  none, so the reader never sees the slot itself.
  `providerErrorHints` maps each failed provider whose class has a sentence to
  that sentence. The all-providers-failed text appends them after the class
  list, one `provider: sentence` per arm separated by ` | `, in
  `providersFailed` order: `. tavily: <sentence> | exa: <sentence>.` `unknown`
  has no hint — nobody classified it, so nothing is invented.
- **Abstain is a successful policy outcome, and it needs evidence.** It leaves
  `isError` absent and exposes the marker in `structuredContent.abstain`. It is
  written only when the domain policy is active, zero results survive, at least
  one provider answered, no arm was cancelled, and either the gate dropped
  arrivals (`gate: "post"`) or every queried arm answered with nothing and none
  failed (`gate: "pre"`). A search where every arm failed is `failed`, never
  `abstain`. For `research_web`, the marker describes the **last round only**.
  Results merged from earlier rounds stay in the merged set, so a non-null
  marker does not mean the whole result set is empty. `outcome` is this call's verdict:
  when it holds merged results it is `answer` whatever the last round said; with
  none, the completed round's verdict, except that `failed` reads `empty` when
  an arm answered earlier. It is null only when the
  caller aborted before any round finished, where `interrupted: true` says why.
- `query_knowledge` has no handler-level catch. Adapter resolution and
  retrieval are designed to keep going when something fails. But an
  unexpected exception reaches the SDK, which returns it as an `isError`
  result (raw message). It does not become a normal empty result.

## Cancellation

The MCP request signal is the one cancellation path for `search_web`,
`research_web`, and `ans_chat` (apps/mcp/src/tools/signal.ts).

- **stdio** — the SDK handler context signal (`notifications/cancelled` on
  the same connection).
- **Stateless HTTP** — a fresh server per POST has no same-connection
  notification channel. So a client disconnect (response stream close) aborts
  the per-request `AbortController`, and the handler reads that signal from
  request-scoped storage.
- `search_web` skips its post-search session write when cancelled.
  `research_web` stops after the aborted round. `ans_chat` aborts the agent
  loop and skips LLM construction, session minting, and budget settlement for
  a request that was already cancelled. A chat cancelled *while running* is a
  different case (#303): the wait ends, but the task does not — late
  settlement, background summaries and the observation write still finish
  before its `task_records` row is closed (with exit 1), and no reply is
  returned to the cancelled request.
- `recall_memory` and `query_knowledge` do not read the request signal.
- Cancellation is a transport outcome, not a new error shape that users see.

Upstream cancellation differs per provider. AnySearch aborts each POST, but
concurrent searches share one MCP handshake, so it follows the first caller's
signal: later callers cannot cancel that wait, and if the first caller cancels,
both searches may fail together. Exa forwards the signal as a trailing request
option (#216) on its REST arm, and passes it straight to `fetch` on the
free-quota arm. Tavily's SDK exposes none (#32).

## Client identity

- A modern `2026-07-28` `tools/call` carrying
  `_meta["io.modelcontextprotocol/clientInfo"]` is read from the SDK request
  context and mapped to the observation trace's `client_id`.
- A legacy `2025-11-25` stateless HTTP tool call carries no per-request
  identity and records `mcp_unknown`. That is the expected value, not a
  lookup failure.
- The `initialize`-body extraction is a fallback, not a cross-request
  guarantee. The transport `session_id` stays empty on the MCP path.
  Cross-call state uses the explicit `ans_chat` handle instead.

## Both protocol versions

The hand-written server targets the stable `2025-11-25` revision and serves
modern clients through the SDK's legacy fallback.

- `initialize` claiming `2026-07-28` is answered with `2025-11-25`. Legacy
  clients (`2024-10-07` … `2025-11-25`) get their own version echoed.
- Both protocol versions get the five-tool `tools/list`.
- The server stays legacy-only. `server/discover` returns JSON-RPC `-32601`
  (`MethodNotFound`) even with a modern `_meta` field on stdio/in-memory,
  or on HTTP without the version header.
- On HTTP, a non-initialize request that sends
  `MCP-Protocol-Version: 2026-07-28` is rejected before dispatch with HTTP 400
  and JSON-RPC `-32000`. Send the negotiated `2025-11-25` instead.
- Pinned by `apps/mcp/test/dual-era.test.ts` (including the discover and
  version-gate cases) and by the built-artifact smoke (negotiation plus the
  five-tool list).

## `ans_chat` session handle

A session id here is a resume key inside the store, not an MCP transport
session. The `2026-07-28` revision removed protocol-level sessions and
tells servers to use explicit, server-minted handles (SEP-2567).

- The first call without `sessionId` mints `createSession("mcp")` and returns
  the id in `structuredContent.sessionId` and as a text block, so content-only
  hosts still show it to the model. In an armed research domain the ledger line
  follows it as the final text block, making the handle block second-to-last.
- A later call that passes the handle back as `sessionId` goes through
  `ensureSession()` and is reused. `MemoryPipeline` is then built with
  `store` + `sessionId`, so the session's L1 summary / L2 recall memory and
  domain retrieval injection continue in that session. The conversation
  transcript also continues: PI keeps its own append-only session record under
  `ANS_PI_SESSION_DIR` (default `pi-sessions/` under `~/.ans`, beside the durable DB only when `ANS_DB_PATH` names one), keyed by a
  hash of the handle, so a follow-up request carries the earlier turns — and
  still does after a process restart. The record is the source of truth for
  history; the store holds the research archive and the memory anchors.
- One session record has one writer, so same-session requests serialize —
  within a process and across processes (#266). The cross-process lock lives
  in a `locks/` folder inside `ANS_PI_SESSION_DIR`: the holder records its
  pid/host and refreshes a heartbeat, a local holder whose process is
  confirmed alive is never preempted, and once the holder's process is
  confirmed dead the next waiter takes over at once. The 10-minute stale
  window governs the owners this machine cannot confirm — another host, a
  missing identity, or a pid the probe cannot classify — judging them on
  the heartbeat alone. A busy answer names the lock directory (`leases/<file>`
  under the session-records root for an MCP result; the CLI prints the full
  path), the holder's pid and host, when the lock was taken, and the one way out —
  worded for what the probe found: a confirmed-alive holder is told to clear
  the lock only if its pid was recycled (the start time is what lets a person
  tell), a confirmed-dead one is told to delete it, and a lock with no
  readable identity is asked about nobody in particular. Different sessions still run in parallel. No evidence
  exists for network-filesystem session directories; same machine only.
- A chat **attempt** is the wider unit around that run: lease → record start →
  run → record result (#299). Its lease lives in a `leases/` folder beside
  `locks/` and covers the two `chat_projects` writes, so two attempts on one
  session cannot leave a completed row behind a still-running one. A second
  attempt on a session that is already leased fails **immediately** with a
  "this session is running elsewhere" result naming the handle — it does not
  wait. That replaced the earlier two-minute wait, which was a decision rather
  than a bug: an attempt that cannot begin has nothing to wait for. Asking the
  user whether to fork or wait belongs to #317.
- The single-writer rule is a property of this build. Released versions up
  to and including v0.1.2 predate the lock (#266) and the reservation owner
  table (#275): they write the same session without taking the session lock
  and leave reserved amounts with no owner row. When upgrading, stop the
  old processes first — an old process still running against the same
  session spends against the same cap while the new build holds the lock,
  and nothing in either build can stop it.
- Leftover reserved amounts with no owner row (a pre-#275 build's writes)
  are deliberately not cleared (#279). Clearing them cannot prove the old
  writer is gone, and a still-running old process would then spend against
  the same cap — measured at 21% over tokenCap in #279's repro. The
  recovery is starting a new session: a fresh sessionId starts with a clean
  budget row. A rejected reserve whose session holds such a leftover says
  so in its error message instead of reading as plain exhaustion.
- A run that is cut off before the provider reports its final usage returns
  no answer text, and its `structuredContent` says `interrupted: true` with
  a `usage.run` block whose `costSource` is `"unknown"` and whose `missing`
  names the accounting that never arrived. The block is present on purpose:
  omitting usage would read as "this run was free", and the spent tokens of
  a cut-off run are simply unknown. The same handle still resumes the
  session later.
- Omitting the handle is the explicit single-shot mode: a fresh session per
  call, no cross-call continuity, and one session row minted per call. With
  the domain retrieval adapter set to `fts`, that fresh session can still
  receive the store-level shared research archive. Single-shot describes conversation continuity, not
  an empty knowledge context.
- A malformed handle — anything that is not 1..128 visible ASCII characters
  — is ignored and the call keeps going: it runs single-shot, no fake handle is
  returned, and the answer still comes back. A non-string value is a wire
  type error before the handler.
- Memory wiring keeps going when it fails. If the store cannot create or
  register the session, the call still answers but returns **no**
  `sessionId`. Clients must check for the handle before relying on
  continuity.
- The handle is **not** a security boundary. The store is the isolation unit.
  A client that can reach the server can already
  read the store-level research archive.
- Memory writes start in the background while a call runs. Consolidation state
  is awaited; the L1 rolling summary and L2 recall start fire-and-forget (each
  summary call is bounded by the 90 s summary budget), but the response waits
  for `flush()` to drain them before it returns. A drain failure is ignored so
  the answer still returns.

Within `ans_chat` runtime state, only the LLM client is shared across the
process. It lives in a process-level cache keyed by provider, model, base-URL
fingerprint, API kind, and context window. A rotated `ANS_LLM_API_KEY`
rebuilds the cached client. Conversation state, session handles, restore
points, and budget state stay per call / per session.

### Task closeout (#303)

Every MCP tool call is one task: `mcp.ans_chat` for the chat/consolidation
entry, and `mcp.search_web` / `mcp.research_web` / `mcp.recall_memory` /
`mcp.query_knowledge` for the rest (#304). When a task
was registered, a result that carries `structuredContent` also carries
`structuredContent.closeout`:

| Field | Meaning |
|-------|---------|
| `taskId` | The task record this call ran as. |
| `kind` | `mcp.ans_chat`. |
| `state` | Whether the record's END was written — not how the turn went. `"ended"` = the row is closed; `"open"` = the end write failed and the record stays open (an upgrade sees it as a blocker instead of reading a missing row as "nothing was running"). The outcome is `exitCode` (+ `interrupted`), so the two cannot be confused. |
| `exitCode` | `0` completed, `1` failed or interrupted. |
| `interrupted` | The answer stopped early (cancellation). |

Two results deliberately carry no closeout, and neither is an omission:

- Any error except a budget stop. A generic error result (a config fault, a
  refused continuation) stays bare; the summary-rebuild report keeps its
  `summaryRebuilds`-only shape (#264) and does not grow a task block. In both
  cases the task record is still written and ended — read the row.
- A store without the registry seam runs unregistered (a stderr warning), so
  there is no task and nothing to report.

The closeout is written **after** the handler resolves — after
`flushMemory()` (background summaries) and after the observation write. A
cancelled request gets no reply at all (the SDK drops a response for an aborted
request signal), so the record is what says what happened.

Two cancellation details worth knowing:

- A run whose provider stream never closed books its real usage later (#188).
  `ans_chat` gives that tail a short bounded window (250 ms — cancellation has
  to stay snappy, and a stream that never ends is not helped by waiting longer)
  before writing the closeout, and the interrupted answer says which happened in
  `structuredContent.lateSettlement` (a sibling of `closeout`, not a field
  inside it): `"settled"` — the task row is final; `"still-running"` — the
  provider never ended and the delta will land on the task row afterwards;
  `"failed"` — the write failed, so the row is ended but the spend was not
  booked (the runtime logs the failure too). It never waits unboundedly.
- Any cancelled request's task is recorded as unfinished (`exitCode: 1`),
  including one cancelled before its run started, where no provider call was
  made. "Cancelled" is not "completed without output".

### Post-work tasks in the hook service (#307)

The MCP tool call is not the only place a task row comes from. The hook IPC
service (`ans-plugin-server`) also writes to the durable DB — the project-index
rows behind `POST /index` and the config audit behind `GET /policy`. Each of
those runs as its own task row:

| Field | Value |
|-------|-------|
| `kind` | `server.project_index` or `server.policy_audit` |
| `entry` | `server` |
| `origin` | `follow-up` — work that exists because another request finished, not a new request |
| `parent_task_id` | The task this tail belongs to, when a real row is named. A parent id that is not in this database is recorded as **no link** (never a dangling reference); the registry reports `parentLink: "unknown"` for it and `"none"` when no parent was named at all |

`/index` answers only after its row ends. The `/policy` audit runs behind the
answer instead: the hook that reads the policy has a 3-second budget, and making
its answer wait on a store write would turn a slow audit into "policy
unreachable". `/purge` is not post-work of another request — it keeps its old
synchronous behaviour and no follow-up row.

The distinction matters to a reader of the task table: an entry with `origin =
"independent"` is a request waiting or running, while `origin = "follow-up"` is
the tail of one. Both are work that must finish, so neither is discarded. The
column only says what the reader is looking at, and a follow-up may start after
its parent ended — that is what a tail looks like. Which tasks block an upgrade,
and how a stuck one is reported, belongs to the upgrade coordination ticket;
this page only describes the rows that exist.

The conversation handle is no longer the owner of this run's quota (S5). With
a task registered, `ans_chat` neither initializes nor releases the session's
`[budget]` row; the run's calls, compaction, summaries and late settlement
settle on the task's own `task_budgets` row. Resuming a conversation therefore
spends none of its history. A budget that cannot be attached to a task (a
store without the registry/budget seams, a registry that fails to open) does
**not** fall open to unmetered when the domain declares `[budget]`: the call
stops.

### Budget stops in `ans_chat` (#303)

A stop the runtime decided is machine-distinguishable from an upstream
failure. This is the one error result that carries `structuredContent`
(`errorKind` is a classification, not the success output schema):

| `structuredContent.errorKind` | Cause | What happened |
|-------------------------------|-------|---------------|
| `budget-not-established` | The domain declares `[budget]` and the task budget could not be created (no registered task, no ledger seam, row creation failed). | Nothing was sent to the model. Fix registration/store or the caps — not a provider problem. |
| `budget-rejected` | The budget refused the run (tokens or calls): the task's own budget here, the session row's cap on the unmigrated session form. | The run stopped at the call the budget refused. Anything already spent stays on the task's row — raise `[budget]`; the next call starts a fresh task budget. |

Both carry `structuredContent.operation` (`chat` or `consolidate`),
`structuredContent.budget` (`stopped`, `reason`, `detail`), the `taskId` when a
task was registered, and a `usage` block that names why it has no figure.
Generic upstream failures keep the bare `<tool> error: ` result shape with no
`structuredContent`.

### Search and research tasks (#304)

`search_web` and `research_web` follow the same rule as `ans_chat`: one tool
call is one task (`mcp.search_web` / `mcp.research_web` in `task_records`), and
the Active Domain's `[budget]` caps that task. A bare search has no session, so
nothing is charged to any conversation.

- Every research round draws from the SAME task row. A `deep` call can make up
  to three provider searches under one budget; the rounds do not each start a
  fresh quota. Without a next-question source the call stops after round 1, so
  it makes one.
- A result that carries `structuredContent` also carries `closeout` when a task
  was registered. The fields are the same as the `ans_chat` closeout, with
  `kind` naming the search tool.
- A budget stop carries `structuredContent.errorKind`:
  - `budget-not-established` — the domain declares `[budget]` and the task
    budget could not be created. No provider request is sent.
  - `budget-rejected` — the reservation did not fit the cap. No provider
    request is sent for that call; earlier rounds of a research call already
    settled on the same row, and the text says how many.
- An undeclared domain still registers the task and writes no budget row.
- A cancelled call is not a clean finish: the result says
  `structuredContent.interrupted: true` and the task ends with exit code 1.
  The engine returns whatever arrived instead of throwing, so without that
  marker a cut-off search would be recorded as completed.

`recall_memory` and `query_knowledge` are tasks too (`mcp.recall_memory` /
`mcp.query_knowledge`), even though they bill no model call and write no budget
row. Their closeout is what lets a hook's follow-up work (an index write, for
example) name the request that caused it (#307).

### Upgrade preflight (#309)

A normal upgrade pauses new tasks before replacing anything. While that pause is
in effect, every tool call this server would start as a new business task is
refused immediately:

- the result is `isError: true` with `structuredContent.errorKind:
  "upgrade-in-progress"` and `structuredContent.upgrade = { admitted: false, gate }`;
- **the handler never runs** — no provider request, no model call;
- **no task row is written** — nothing ran, so nothing is left open to block the
  upgrade that refused it;
- the refusal is **not queued and not replayed**. It is a pause, so a host must
  retry it after the upgrade, not as a failure.

There is no `taskId` or `closeout` in that result for the same reason: there
was no task. `ans upgrade status` shows the current pause, `ans upgrade wait`
starts one and waits for accepted work, and `ans upgrade cancel` ends it.

A long-running MCP server keeps serving; what it cannot do while paused is start
new work. Work it had already accepted (its tail settlement, background
summaries) still finishes, which is what an upgrade is waiting for.

## Environment and auth

Search keys and the `ans_chat` LLM key resolve the same way: environment first,
then the user credential file — the plaintext, owner-only
`~/.ans/credentials.json` that `ans auth set <provider>` writes. This server
rereads that file before every search and never writes it (#301, #715), so
hosts that inherit their environment (the usual `mcp.json` / `.mcp.json` /
`config.toml` registration) need no `env` block, and an edited file needs no server restart.
`ans auth` reports which source supplies each key; `GLOSSARY.md` carries the
file's definition and protection, `docs/ans-layout.md` its position.

| Variable | Used by | Effect |
|----------|---------|--------|
| `ANS_DOMAIN` | engine construction | Selects the current domain (TOML allowlist + provider set). When unset, falls back to the persisted selection in `~/.ans/config.env` (if any); an explicitly empty `ANS_DOMAIN=""` means no domain and does not read the file. When a declared domain is missing, invalid, or broken, startup stops with `DomainConstraintError` instead of falling back to unfiltered search. Snapshotted at startup. |
| `ANS_DB_PATH` | engine construction | Store path; default `~/.ans/ans.db`. The directory and DB get owner-only permissions when created (best-effort). |
| `ANS_DOMAINS_DIR` | engine construction | Extra directory of domain TOMLs, prepended to the default search chain. Snapshotted at startup. |
| `EXA_API_KEY` / `TAVILY_API_KEY` / `ANYSEARCH_API_KEY` | provider adapters | Per-provider keys. All three search on the provider's free quota when one is absent; Exa then switches to its own MCP endpoint. An env key is a startup snapshot (a change needs a restart); a key in the user credential file is reread before every search (#715). |
| `ANYSEARCH_ENDPOINT` | anysearch adapter | Upstream MCP endpoint override (default `https://api.anysearch.com/mcp`). A value ending in `/v1/search` is rewritten to `<base>/mcp` once per process with a stderr warning. Snapshotted at startup. |
| `ANS_MCP_KEY` | HTTP transport | Standalone: when set, every HTTP request must send `Authorization: Bearer <key>`; unset leaves HTTP unauthenticated (still bound to `127.0.0.1`). Shared daemon: trimmed non-empty value is the only accepted bearer (strictly overrides the install token); blank counts as unset. Wrong/missing tokens return 401 with `{error:{code:-32001, message:"Unauthorized"}}` (an error object, not a full JSON-RPC response). |
| `ANS_MCP_SERVER_REGISTRY` | shared daemon discovery | Test override naming the discovery file directly instead of `~/.ans/mcp/<domain>.json`. |
| `ANS_MCP_IDLE_MS` | HTTP transport (shared daemon and standalone) | Idle-exit window in milliseconds. Both HTTP modes default to `1800000` (30 minutes); stdio never enables idle exit; an explicit value, including `0` (disabled), wins. Blank means unset; bad, negative, non-integer, NaN, Infinity or out-of-range values fall back to the default with one stderr warning. In-flight `/mcp` requests, in-process MCP tasks and pending memory writes count as activity; `/health` does not reset the countdown; a pending late settlement gets one idle cycle of grace; an active `upgrade_gate` row or pause record keeps the server alive. When the disk `build-info.json` shows a valid `buildId` different from this process's own, two consecutive idle checks of the same id exit; a missing/corrupt stamp or an unstamped process is unknown, never stale. Exit order: stop timer → close server → clear our own discovery record (daemon only) → confirm active=0 → end the process record → run teardown → release the singleton lock (daemon only) → exit 0. |
| `ANS_SERVER_URL` / `ANS_SERVER_TOKEN` | plugin server client and daemon token | Address and bearer token of the local plugin server; `ANS_SERVER_TOKEN` is also the daemon token fallback between `ANS_MCP_KEY` and `~/.ans/server-token`. When unset, MCP reads the address published in `~/.ans/server.json` and the token in `~/.ans/server-token` (`%USERPROFILE%` on Windows), then falls back to `http://127.0.0.1:33333`. No token means no server has run for this installation; the fallback then reports itself unavailable. |
| `ANS_URL_ALLOWLIST` + `ANS_ALLOW_ENV_OVERRIDE` | engine URL gate | Dev-only append-only allowlist override: a comma-separated host list, applied only when `ANS_ALLOW_ENV_OVERRIDE` is `1`/`true` (`0`/`false`/empty keeps it off; any other value makes the policy deny by default when it resolves). Domain TOML `urlAllowlist`/`urlDenylist` remain authoritative, and deny has no env override. Read once at engine construction; a changed value needs a restart. |
| `ANS_LLM_PROVIDER` + `ANS_LLM_MODEL` | `ans_chat`, `research_web` next question | Required for `ans_chat`: missing either makes the call an error result. For `research_web` they are optional — without them (or a key) the call simply stops after round 1. |
| `ANS_LLM_API_KEY` | `ans_chat`, `research_web` next question | Credential for the upstream; a rotation rebuilds the cached client. When it is unset the key comes from the `[llm].env_key` variable, then the provider's own env (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GOOGLE_API_KEY`), then a key stored with `ans auth` in the user credential file — an exported key is never shadowed by the file. |
| `ANS_LLM_BASE_URL` + `ANS_LLM_API` | `ans_chat`, `research_web` next question | Custom upstream. `ANS_LLM_API` must be `chat`, `messages`, or `responses` whenever `ANS_LLM_BASE_URL` is set; `research_web`'s next-question call treats the missing kind as "no model" instead of failing. |
| `ANS_LLM_CONTEXT_WINDOW` | `ans_chat`, `research_web` next question | The real model window. It drives request budgeting, the L0 low-water mark, PI's compaction trigger, and the window reported back in `structuredContent.context`. It overrides a catalog model's own window; a malformed value fails an `ans_chat` call rather than silently defaulting to 128K, and only means "no model" for the next-question call. |
| `ANS_PI_SESSION_DIR` | `ans_chat` | Where PI keeps its append-only session records. Defaults to `pi-sessions/` under `~/.ans`, beside the durable DB only when `ANS_DB_PATH` names one. Threading the same `sessionId` back resumes the conversation, including after a restart. |
| `ANS_PI_LOCK_STALE_MS` / `ANS_PI_LOCK_TIMEOUT_MS` | `ans_chat` | Override the cross-process session lock windows: how long a lock whose owner this machine cannot confirm is kept (default 600000), and the same-session wait cap before "session busy" (default 120000). The wait cap applies to the run lock only: a chat attempt's lease never waits and answers "running elsewhere" at once (#299). Meant for observing expiry and recovery in seconds during a test run; an unparsable value keeps the default. |
| `ANS_PI_COMPACTION_RESERVE_TOKENS` / `ANS_PI_COMPACTION_KEEP_RECENT_TOKENS` | `ans_chat` | Override PI's compaction thresholds (defaults 16384 / 20000). Meant for forcing compaction on a small context during a test run; an unparsable value keeps PI's default. |

Auth layers are separate. Provider keys authenticate upstream calls.
`ANS_MCP_KEY` (and the daemon's install-token fallback) guards the HTTP
listener. The LLM trio configures `ans_chat` and the next-question call in
`research_web`. stdio has no transport-level auth; it runs as the process that
spawned it.

Daemon vs. standalone HTTP boundary summary (full details in
[Shared daemon (`--daemon`)](#shared-daemon---daemon)):

- **Daemon auth**: always requires `Authorization: Bearer` on `/health` and
  `/mcp` (`ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token`, constant-time
  comparison); standalone keeps optional `ANS_MCP_KEY` and anonymous `/health`
  when unset.
- **Daemon HTTP boundary**: loopback-only `Host` and `Origin` (403 before 401),
  loopback-only CORS reflection (`OPTIONS` 204 before auth), 1 MiB JSON body
  cap (413/400 JSON, redacted 500).
- **Same-OS-user trust boundary**: the daemon, bridge, and resident plugin
  server share one installation token and one store; `127.0.0.1` does not
  isolate other local OS accounts, `x-ans-project` is workspace selection (not
  authorization), and `[recall].projects` is not principal isolation.
  `ANS_MCP_URL` is explicit operator input (not restricted to loopback;
  pointing at a remote host sends its bearer token there). See also
  [limitations.md](limitations.md).

## Upstream provider transport matrix

Two axes are easy to mix up: the **MCP server transport** (stdio or
Streamable HTTP, above) and the **upstream transport each provider adapter
uses** (below).

| Provider | Upstream transport | Wired search surface | Answer mode | Domain pre-filter | Vertical routing | Cancellation | Usage endpoint (upstream / adapter) |
|----------|-------------------|----------------------|-------------|-------------------|------------------|--------------|-------------------------------------|
| anysearch | MCP Streamable HTTP (`POST /mcp`, hand-written JSON-RPC; not the official SDK) | `search` (fast / index / deep; an `answer` request degrades to a plain search) | no | no (post-filter only) | yes (`domain` / `sub_domain` / `sub_domain_params`) | yes, per POST (shared-handshake caveat) | upstream none; adapter not wired |
| exa | official `exa-js` SDK with a key; Exa's own MCP endpoint without one (free quota) | `search` (fast / index / deep) + `answer` (REST arm only; the free arm has no `answer`) | yes (`answer()`, citations kept with `verified:false`; an answer failure degrades to results plus a stderr line) — REST arm only | yes (`includeDomains`, `search()` only) — REST arm only | no | yes (`signal` trailing option on `search()` / `answer()`; the free arm passes it to `fetch`) | upstream none; adapter not wired |
| tavily | official `@tavily/core` SDK (REST/JSON) | `search` (fast / index / deep map to `search_depth` `fast` / `basic` / `advanced`; upstream also has `ultra-fast`, not exposed) + `answer`; keyless covers search and extract only | yes (`includeAnswer`) | yes (`include_domains` with `include_domains_mode` `restrict` / `prefer`, default `restrict`; adapter sends `restrict`) | no | no (SDK exposes no signal; 1.1.0 still none) | upstream `GET /usage`; already called by `probes.ts`, `doctor --live` and `auth set`; not wired into `usage()` |

The Tavily row was checked on 2026-12-25: `search_depth` and
`include_domains_mode` (2026-12-25,
<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>),
keyless search/extract scope (2026-12-25,
<https://docs.tavily.com/documentation/keyless.md>), `GET /usage` (2026-12-25,
<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>), and
no signal in 1.1.0 (2026-12-25,
<https://docs.tavily.com/sdk/javascript/reference.md>).

This table only lists what our adapters actually wire, not everything in the
upstream catalogs. Two upstreams speak MCP here: AnySearch's own endpoint, and
Exa's free-quota arm. In the upstream catalog Tavily also has a hosted MCP
server — `https://mcp.tavily.com/mcp/`, Streamable HTTP, five tools
`tavily_search` / `tavily_extract` / `tavily_crawl` / `tavily_map` /
`tavily_research`, OAuth 2.0 or an API key, and keyless covering search and
extract only (2026-12-25, <https://docs.tavily.com/documentation/mcp.md>;
2026-12-25, <https://docs.tavily.com/documentation/keyless.md>).
This repo uses only the `@tavily/core` REST SDK and does not wire it: that SDK
already covers the wired search, answer, domain pre-filter and extract, while
crawl, map and research are not wired.

`zone`, `language` and `format` are REST `/v1/search` fields only. The MCP
`search` schema has none of them, and this MCP-only adapter never sends them;
`extract` does not accept `format` either.

Provider selection comes from the current domain's `sources.enabled`. A
provider that cannot be constructed is skipped and recorded in
`providerBuildErrors`. If no provider can register, the search is an error,
not an abstain. Exa and Tavily run on their official SDKs — Exa only when a
key is configured. Exa's hosted MCP server is also wired, but only as the
no-key arm: it is the one way to search Exa without a key, and it gives up
`answer` and the upstream domain pre-filter to get there. Tavily's hosted MCP
server exists upstream but is still not used (see `Upstream provider transport
matrix` above).

Exa's `includeDomains` applies only to `search()`. Its separate `answer()`
call does not receive the allowlist, and the kernel does not URL-gate answer
text or citations.

The AnySearch adapter wires `search` and, for the internal `fetch` tool,
`extract`. A live `tools/list` on 2026-12-25 returned five tools
(`batch_search`, `extract`, `get_sub_domains`, `score`, `search`), while the
official `/docs/mcp-install` page still lists four. `get_sub_domains`,
`batch_search`, and `score` are not wired, and this client does not pin the
upstream tool count. `score`'s description calls it MANDATORY; this adapter
never calls `score`, and whether the upstream enforces it is untested.
A successful
`search` reply's non-empty `_meta.request_id` is recorded as a diagnostic
correlation id on the observation span when a caller supplies one. It never
enters results and is never an idempotency key. A failed reply throws before
extraction and records nothing. Upstream REST
`POST /v1/search` is live (only `GET` returns 404). This adapter speaks MCP
only, so the `/v1/search` → `/mcp` rewrite is a compatibility shim, not a
retirement notice. Page reads try Exa, then Tavily, then AnySearch, whatever
order the domain's `sources.enabled` lists; an arm that fails as a whole — a
thrown call, or a per-URL failure whose class is quota, auth, the free-quota
wall or a dead session — is not called again in the same run (#610).

## Verification

These commands are the repo's MCP verification ladder. The first two need no
provider or LLM keys.

| Command | What it proves |
|---------|----------------|
| `pnpm -C apps/mcp check` | TypeScript typecheck of the server source (`src/**/*.ts`). The test files run through `tsx` and are not part of this `tsc` pass. |
| `pnpm -C apps/mcp test` | Source-level suites: tool registration/schemas, abstain, failure semantics, protocol-version negotiation, cancellation (search + `ans_chat`), shared LLM cache, client attribution, provider diagnostics, research depth, `recall_memory` plugin-server fallback degradation, shared daemon lifecycle/security/idle exit, thin stdio bridge forwarding/backoff, and `ans mcp status`. |
| `pnpm -r build` (or building both `@anysearch-cli/mcp` and `@anysearch-cli/cli`) then `node scripts/mcp-dist-graph.mjs` | Checks both built `apps/mcp/dist` and `apps/cli/mcp/dist` static and dynamic import graphs (both directories are required): `index.js` static imports stay Node-builtins-only for `--help`, stdio/bridge chunks never pull `express` or `@modelcontextprotocol/node`, the HTTP chunk stays isolated and lazy-loaded, and every chunk lives beside `index.js`. |
| `pnpm --filter @anysearch-cli/mcp build` then `node scripts/mcp-smoke.mjs` | The **built** `dist/index.js`, on both transports: stdio and stateless-HTTP `initialize`, `tools/list` with all five tools and their type descriptions, and protocol-version negotiation (`2026-07-28` → `2025-11-25`, legacy echo). No provider or LLM keys are required because it never calls a tool. Unset `ANS_MCP_KEY` first: the smoke's `/health` probe sends no auth header and would time out. CI runs `--help` separately before this script. |
| `node scripts/ship-gate.mjs` | The release gate: workspace check/test/build, pack + install verification, `mcp-dist-graph` on workspace `apps/mcp/dist` and `apps/cli/mcp/dist`, a real stdio `initialize`, the packaged CLI/MCP observation round-trip, stdout purity (with bridge stdout framing checked separately), and boot with a scrubbed environment and no provider backend (the boot still succeeds when providers fail). |
| `pnpm check` / `pnpm test` (root scripts; `pnpm -r check` / `pnpm -r test` also work) | Whole-workspace typecheck / test. Before any non-docs merge, rebase onto current `origin/main`, pass `pnpm gate` locally, and verify CI `check-build` is green (see [agents/gate-rules.md](agents/gate-rules.md)). |
| conformance heartbeat (`.github/workflows/conformance.yml`) | Scheduled `@modelcontextprotocol/conformance` run against the HTTP transport. It targets stable `2025-11-25`, expects no known failures, and is **non-blocking by design** (spec drift is surfaced, not gated). |
| `ans-mcp --help` (or `ans mcp --help`); `ans mcp status`; `curl 127.0.0.1:3001/health`; `curl -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -X POST 127.0.0.1:3001/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` | Manual liveness and read-only daemon status. The POST needs both content types in `Accept`, or the locked SDK returns 406. In `--daemon` mode (or standalone with `ANS_MCP_KEY` set), every request including `/health` requires `Authorization: Bearer <token>`; a missing or wrong token returns 401. |

`node scripts/ship-gate.mjs` is the release verdict. A green `apps/mcp`
suite alone does not prove the packaged artifact boots or that the protocol
channel stays clean.

## Related docs

- [limitations.md](limitations.md) — full known-limitations record.
- [vertical-domains.md](vertical-domains.md) — vertical vocabulary snapshot and upstream semantics.
- [rag-adapters.md](rag-adapters.md) — `none` / `note` / `fts` adapters, injection shape, and budgets.
- [agents/domain.md](agents/domain.md) — single-context documentation convention.
- Host-specific registration and hooks: [claude-integration.md](claude-integration.md), [codex-integration.md](codex-integration.md), [codebuddy-integration.md](codebuddy-integration.md), [antigravity-integration.md](antigravity-integration.md), [deepseek-harness-integration.md](deepseek-harness-integration.md), [capy-integration.md](capy-integration.md).
