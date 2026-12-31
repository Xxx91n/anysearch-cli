# Known limitations

- **Plugin server on ≤0.0.3 needs a manual start** — `@anysearch-cli/plugin@0.0.3`
  ships no bin. Run
  `node "$(npm root -g)/@anysearch-cli/plugin/dist/server/index.cjs"` once per
  machine. Fixed in 0.0.4 as the `ans-plugin-server` bin.
- **The resident plugin server (`ans-plugin-server`) is always started manually** —
  every release leaves `ans-plugin-server` under operator control (no
  autostart, OS service, scheduled task, or `ans server start/stop`). The
  shared MCP daemon does not embed `/mcp` inside the plugin server, never
  reads `project-index.db` directly, and never spawns `ans-plugin-server` on
  its own; `ans doctor` reports a read-only plugin-server status row (and
  probes `/health` only with `--live`). When the plugin server is not running:
  - `recall_memory` still returns internal research-archive hits, sets
    `projectIndex: []`, explains the cause in `projectIndexNote` (prefixed
    `project index unavailable: `), and does not set `isError: true`; the other
    four MCP tools are unaffected.
  - Hook URL policy on Claude Code, Codex CLI, CodeBuddy, and dsh uses the
    local `.ans/policy.json` cache when present and fails closed to `ask`
    when no cache is available (which denies in headless runs with no approval
    channel).
  - Hook recall preheat and `/index` writes become fail-open no-ops.
  - Antigravity hooks always emit `allow` (fail-open).
- **Same-OS-user trust boundary for the shared MCP daemon, bridge, and plugin server** —
  the shared MCP daemon (`ans-mcp --transport http --daemon`), the thin stdio
  bridge (`ans-mcp --bridge`), and the resident plugin server
  (`ans-plugin-server`) share one installation token (`~/.ans/server-token`)
  and one local store (`~/.ans/ans.db`). Processes running under the same OS
  account are inside the trusted boundary. Binding `127.0.0.1` does not
  isolate other local OS accounts on the same machine; other accounts are
  blocked only by best-effort file permissions and the bearer token.
  `x-ans-project` selects a workspace for `recall_memory` and is not
  authorization; `[recall].projects` is a cross-project read allowlist, not
  principal isolation; and a shared bearer token only blocks unauthenticated
  callers. Multi-principal deployments require separate stores and separate
  daemons/tokens, or OS/network isolation. `ANS_MCP_URL` is explicit operator
  input and is not restricted to loopback: pointing a client at a remote
  endpoint sends its bearer token there (the dsh plugin requires `https://`
  plus an explicit `ANS_MCP_KEY` or `ANS_SERVER_TOKEN` for non-loopback URLs
  and never sends `~/.ans/server-token` off-machine).
- **Hook templates on ≤0.0.3 point at library files** — `configs/*/hooks.json`
  Pre/PostToolUse entries reference `dist/hooks/{preheat,distill}.cjs`
  (decision libraries with no stdin main) instead of `adapters/<host>.cjs`.
  Wire hooks per `docs/codebuddy-integration.md` / `docs/claude-integration.md`.
  Fixed in 0.0.4 (0067).
- **Hook adapters before this fix read `stdin.event`** — real hosts inject
  `hook_event_name`. On ≤0.0.3 the hooks install but do nothing, so the check
  looks green when it is not. Fixed in 0.0.4 with
  `hook_event_name ?? event` on all four adapters + session-start.
- **Claude drops the output keys on ≤0.0.3** — `claude.ts` and
  `session-start.ts` put `additionalContext` / `updatedToolOutput` at the top
  level. Claude Code drops every bare top-level decision key (proven with a
  marker check on 2.1.251). Fixed in 0.0.4: all keys sit inside
  `hookSpecificOutput`.
- **Claude hook template on ≤0.0.3 has the wrong shape** —
  `configs/claude/hooks.json` `{name,command,args}` entries silently poison the
  whole event column on Claude Code (0 hooks fire, no error). Fixed in 0.0.4:
  the official `{matcher, hooks:[{type:"command", command}]}` + `ans-hook-*`
  bin commands.
- **0.0.4 session-start default output is unsafe on Codex** — published 0.0.4
  `session-start.cjs` emits bare top-level `additionalContext` unless
  `--envelope` is passed. codex 0.142.5 drops the bare form about 80% of the
  time (measured). Fixed in 0.0.5: the shipped Codex config passes
  `--envelope`.
- **Codex hook config on ≤0.0.4 is a dead file** — `configs/codex/hooks.json`
  used `{name,command,args}` entries. Codex registers zero hooks from that
  shape, with no error. Fixed in 0.0.5: official schema + `ans-hook-codex` /
  `ans-hook-session-start --envelope` bin commands, generated from one source
  by `scripts/gen-claude-configs.mjs`.
- **Codex adapter output on ≤0.0.4 is dropped, often silently** — bare
  top-level `additionalContext` lands about 20% of the time on codex 0.142.5,
  and `decision.permission` was never emitted. So a URL-policy deny did not
  stop the tool: it ran anyway. Fixed in 0.0.5: all output inside
  `hookSpecificOutput`, with `permissionDecision(Reason)` passthrough.
- **Antigravity hook config + adapter on ≤0.0.5 do not work on real agy** —
  `configs/antigravity/hooks.json` used the Gemini-legacy `{hooks:{...}}`
  wrapper, which agy rejects (`command hook must specify 'command'`, so zero
  hooks load). The adapter read snake_case fields that agy never sends
  (`tool_name`/`session_id`/`hook_event_name`; the real payload is camelCase
  `toolCall`/`conversationId`, and the event comes through argv). Any
  `additionalContext` it emitted would fail protojson and turn the tool call
  into an ERROR. Fixed in 0.0.6: named-hook schema +
  `ans-hook-antigravity <Event>` + camelCase mapping +
  `{decision:"allow"}`/`{}`/injectSteps outputs.
- **Antigravity PostToolUse delivers no tool output (0.0.6)** — the host
  stdin carries `toolCall{name,args}` + `error` only, so distill sees the args
  but not the results on this host. `/index` still collects data on the
  server side, and distilled context rides `injectSteps.ephemeralMessage`
  through a per-conversation pending file.
- **Codex surfaces not yet verified (0.0.5)** — on codex 0.142.5, PostToolUse
  `additionalContext` injection varies within the same turn (the `/index`
  side effect is the durable path). `[hooks.state]` trust-hash persistence has
  not been verified headless. The out-of-domain (`OOD`) `abstain=null` shape
  is noted under allowlist routing.
- **The `anysearch` provider cannot pre-filter** — its MCP `domain` param is a
  vertical routing value (academic..travel), not a hostname allowlist.
  `includeDomains` cannot ride on it. Under a domain allowlist, this provider
  can only be filtered after it returns. This is a real limit, recorded in the
  `retrieval.domain_filter.pre` audit event. Vertical routing is wired
  separately (see `docs/vertical-domains.md`, section "CLI Flags, MCP
  Arguments, and TOML Defaults"); it does not change this pre-filter limit.
- **Tavily does not forward `AbortSignal` (#32)** — provider-side timeouts
  cannot be cancelled through the SDK. `@tavily/core` `^0.7.7` resolves to
  0.7.14, and 1.1.0 still exposes no `signal` on `search` / `extract`; its
  `createTransport` takes only `timeoutSeconds` / `headers` (2026-12-25,
  <https://docs.tavily.com/sdk/javascript/reference.md>). The engine stops
  waiting at a request-level deadline (4s counted
  from the moment the request fans out) and marks unfinished arms as
  `providersCancelled` in its metadata (#478 / #483), but it cannot stop a
  Tavily call that ignores the signal; that call can keep running upstream
  after the search has returned. The default is
  still 4s, and each entry can set a longer budget: MCP tools and `ans chat`'s
  internal search wait 8s, while `ans search --deadline` lets a single terminal
  search wait 500–60000 ms.
- **A cancelled arm is spare capacity, not a lost result** — the request-level
  deadline can return a short pool, so `providersCancelled` stays separate from
  `providersFailed` and is not an error class. All arms cancelled with zero
  results is still reported as an empty success; that classification is tracked
  separately (#460).
- **macOS exit-time `libc++abi` aborts (F-16) — root-caused, fixed, macOS CI
  job restored (#183, after #16 / PR #174).** The family is **not**
  "better-sqlite3 leaks a handle". It is `process.exit()` running C++ static
  destructors while Node's threadpool/native state is still alive. On Apple's
  libc++ the resulting lock on a destroyed mutex is fatal (`EINVAL` →
  `std::system_error` → `std::terminate` → SIGABRT). That is why Linux never
  showed it, and why closing handles alone was not enough.

  Evidence chain: the first promotion (PR #174) was reversed by run
  41913304226 / job 126866247252 (5/76 store test files aborted after their
  assertions passed, zero failures, plus the eval runner child killed by
  signal). After the handle-side fix (registry promoted to
  `@anysearch-cli/store`, tracked/idempotent opener, test-process
  close-on-exit), diag run 42031513303 still lost 4 files: access-chain-telemetry,
  access-chain-verify, eval-abstain, fusion-registry-memory. **Every one was a
  `process.exit(...)` file.** Meanwhile `eval-gate.test.ts` flipped green in the
  same run, purely because `packages/store/src/eval/cli.ts` stopped calling
  `process.exit()`.

  What changed: (a) `packages/store/src/teardown.ts` + `src/db.ts` now use a
  drain-once registry. A teardown whose close throws stays queued for the
  next drain. A tracked handle keeps its registration until the native close
  succeeds. Every store handle is opened through a tracked, idempotent
  close. The eval runner also exits with `exitCode` + unref + a 5s watchdog
  instead of `process.exit()`.
  (b) Store test processes preload `test/helpers/exit-teardown.mjs`, which
  defers `process.exit()` to a natural exit (a recorded nonzero code stays
  sticky). It deliberately does *not* try to track raw test handles. Under
  tsx, an ESM import of better-sqlite3 does not observe a patched CJS
  `module.exports` (proved in CI, diag run 42043443737). Closing handles was
  never what stopped the aborts: the first attempt did close them, and the
  suite still aborted. The preload still keeps a 5s unref'd watchdog for a
  process that refuses to drain. When
  it fires, it names the surviving resources on stderr, so a forced exit is
  always auditable in the CI log.

  Evidence for restoring the macOS CI job: only a full green gate counts.
  There were
  **three consecutive macOS full-gate greens** (9 steps including the store
  suite) on PR #191 — run 42032463918 (head `9d172d3`), run 42034443431
  (head `ef6fda5`), run 42035956744 (head `5acf577`) — after diag run
  42032450895 had confirmed the fix surface (`[pass] turbo run test`,
  `SHIP_GATE_EXIT=0`). `macos-latest` is back in the blocking matrix and
  `REQUIRED_LEGS` pins that leg too. A later run on the CodeRabbit-repaired head adds
  confirmation, but does not count toward the three green runs.

  The remaining risk: anything that still force-exits a process with live
  native state can abort again. The `macos-spillover-probe` job stays
  as a non-blocking early-warning reporter. `apps/mcp` drains the registry on
  its signal and exit paths. `apps/plugin` handles SIGINT/SIGTERM through
  `runShutdown` (`apps/plugin/src/server/shutdown.ts`): it stops accepting
  connections, waits for in-flight requests and registered post-work up to
  `ANS_SHUTDOWN_DRAIN_MS` (default 10 s), then closes stores and exits 0. On
  timeout it exits 1 without closing the stores, leaving the unfinished task
  row visible to upgrade admission.
- **`process.exit()` in tests is no longer a synchronous kill (#183)** — the
  `packages/store` test preload defers it to a natural exit (exit code
  preserved, 5s unref'd watchdog as the backstop). Code placed after
  `process.exit(...)` in a store test file now keeps running in that process.
  All 51 existing call sites are terminal statements or already-failing
  branches.
- **An exit-time `libc++abi` crash can overwrite the abstain exit code** — seen
  on Windows: the teardown crash may replace the `3` that `--fail-on-abstain`
  produced. Automation must read the structured abstain marker (the `--json`
  `abstain` field / MCP `structuredContent.abstain`), not the exit code alone.
- **macOS probe data point #1 was a registration-step red (probe defect,
  closed)** — the 20-run red streak (first: 34927388026) failed at the
  `better-sqlite3` registration check. The check ran from the repo root under
  pnpm's strict layout (`MODULE_NOT_FOUND`, a load-time family, different from
  the exit-time family under probe, and it never reached it). This was a probe
  defect, not the F-16 family. Fixed by #121 (`working-directory:
  packages/store`). The promotion clock linked to it fired (PR #174) and was
  reversed by the first full-gate run. See the prune entry above.
- **Eval ledger locks only detect dead processes, not stuck ones (#577)** —
  the sidecar locks for both eval ledgers (skip/gain and ship override) first
  probe whether the holding PID is alive: as long as the OS reports the PID is
  alive, the lock is never reclaimed, and the 5-minute age timeout only applies
  when liveness cannot be confirmed. The trade-off is that a suspended process,
  a process paused at a debugger breakpoint, or a reused PID holds the lock
  until retry timeout and subsequent callers fail with `ledger lock busy`. The
  error prints the PID, lock `at` timestamp, and full path — once you verify
  that process is gone, delete the lock file and rerun. This trade-off is
  deliberate: the older age-only rule could delete a live writer's lock and let
  two writers corrupt the same ledger. On filesystems without hard links (some
  network mounts), locking falls back to create-then-write; a crash between
  those two steps briefly leaves an anonymous lock that clears only after the
  5-minute mtime window (hard-link filesystems do not have this window).
- **The eval path emits the E3 observation report only, without the D7
  three-strike gate (#591)** — each golden eval case runs on a throwaway
  database, so the consumption track always lacks data (`dataAbsent` is always
  `true`) and four other fields are fixed offline skips, making three
  consecutive strikes structurally unreachable on that path. `packages/store/src/eval/cli.ts`
  and `scripts/ship-gate.mjs` (`stepMemoryEval`) therefore removed the eval-side
  three-strike ledger accounting and red-gate branch. E3 observation field
  completeness checks remain intact, `skip-ledger.json` (`@3`) continues to be
  read and written by `switch-run` (`advanceSwitch` / `readConsumedReadings`)
  against the persistent store for real consumption-track PSI and human review
  escalation, and `scripts/ship-gate.mjs`'s `stepAccessChainVerify` three-strike
  chain gate is unaffected.
- **Installed-package acceptance proves wiring, not model judgment (#267)** —
  `scripts/installed-acceptance.mjs` exercises the real npm-installed product:
  booting the installed MCP server, running two turns of `ans_chat`,
  consolidating selected materials, checking that internal search rows can be
  recalled from another session, and opening a simulated older database. It uses
  a local fake model endpoint, so it verifies transport, request shapes, memory
  wiring, and accounting — not real LLM judgment, real billing, or cache hit
  rates. Consolidation verification branches still rely on controlled checker
  tests plus the real-model A1-A4 run; this lane adds no new real-model
  evidence. The simulated "older DB" is constructed by creating a current-schema
  DB and dropping newer tables rather than loading a file produced by an old
  release; it does not touch r19 or any formal experiment dataset.
- **Page-level assertions use page families, not exact pages** — providers
  rotate URL paths (`/zh/` locale, `/10.x` version, dated
  `/specification/<date>/` variants). So live golden entries assert
  `mustHitPaths` (pathname substring + explicit `tolerate` classes +
  `mustNotHitPaths` negative pins) rather than byte-exact paths. Two
  byte-exact `mustHitUrls` legs survive on frozen dated MCP spec snapshots;
  a third, on the 2024-11-05 transports page, was retired because that page
  only says it is an old version — it never answers whether SSE is deprecated.
  The 10 entries held back for drift were approved in R64 to return to the
  live set. Each golden entry recorded `migration` provenance. The ledger
  `packages/store/eval-quarantine.json` is empty. Watch-marked entries go back
  into quarantine through the same TTL path when a CI run changes.
- **FTS-only installs dedupe by word overlap** — without the optional
  `@anysearch-cli/embedding` peer, memory consolidation falls back to a
  Jaccard similarity floor (θ=0.80). Near-verbatim duplicates are still
  skipped (noop), but paraphrase-level duplicates are not caught (degraded,
  counted in `ConsolidateReport.embeddingAbsent`).
- **Tavily domain filter: `restrict` holds, and the mode field really changes
  behaviour** — live run on 2026-11-23: 10/10 results inside `include_domains`
  for both the default arm and the explicit `include_domains_mode: "restrict"`
  arm, and the same through `TavilyProvider.search`. Swapping the mode to
  `prefer` put 6 of the 7 hosts outside the allowlist, so upstream reads the
  field rather than tolerating it. Subdomain coverage was observed on one pair
  only: a query scoped to `cloudflare.com` came back with four of its
  subdomains, while one scoped to `developers.cloudflare.com` returned only
  itself. Sending the mode without `include_domains` answers 400, so the adapter
  sends the pair together or not at all (#444; before that it sent `"filter"`,
  a value upstream does not document — 200 and inside the allowlist, exactly
  like sending nothing, so that arm proved nothing). `include_domains` takes at
  most 300 domains and `exclude_domains` at most 150; listing a domain matches
  it and its subdomains, listing a subdomain matches only that exact host, and
  wildcards, regexes and URLs with a path, query or fragment are not accepted
  (2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>;
  2026-12-25, <https://docs.tavily.com/changelog.md>). The `/research` endpoint
  stays unmeasured live: its arms need `PROBE_TAVILY_RESEARCH=1`, earlier runs
  recorded INCONCLUSIVE because the probe only read the POST handle, and the
  fixed D arms (accept `POST /research` 201 with `request_id`, poll
  `GET /research/{request_id}` to `completed`, judge `sources[].url`) have not
  been re-run. The POST returns 201 with only `request_id` / `status` (no
  URLs); the completed GET carries `sources[]` with `title` / `url` / `favicon`
  (2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>;
  `providers/tavily/probe-tavily-domains.mjs`).
- **`ans chat` / `ans llm` need an LLM key** (`OPENAI_API_KEY` etc. via
  `ans llm`). Retrieval itself only needs provider keys.
- **`query_knowledge` only retrieves when the current domain (code:
  `Active Domain`) enables `fts` (#155)** — the tool resolves the current
  domain's `rag.adapter` through `RagAdapterRegistry`. For `fts`, it calls `retrieve(query, RAG_DEFAULT_LIMIT)`
  over the store-level research archive, the same internal range
  `recall_memory` reads before its project-index fallback, per the #130 scope
  decision. With `adapter = "none"` or `"note"` it returns an explicit "no
  queryable knowledge adapter" empty result. It does not echo the static note,
  and it does not error. An unknown adapter id falls back to `none` with one
  deduped stderr warning. The input schema stays `{ query: string }`. Every
  shipped domain stays on `none`, so a default install answers empty until a
  domain opts into `fts`. To turn it on, set `adapter = "fts"` under `[rag]`
  in that domain's TOML (replace the existing `adapter = "none"` line),
  select it with `ANS_DOMAIN`, and restart the MCP server.
  `createDefaultEngine` snapshots the current domain at construction, so a
  running server does not see the edit.
- **`rag.adapter = "fts"` reads the store-level shared research archive (#130,
  superseding the #104 CWE-200 disclosure)** — this is a deliberate boundary,
  not an open question. The store is the isolation unit,
  and sessions/domains are retrieval sub-scopes. The #104 CWE-200 finding is
  accepted as this deliberate boundary rather than fixed by a session filter.
  A domain that enables `fts` can surface research saved by any session in the
  same store. All three default-store writers (CLI, MCP cold start, plugin
  server) call the shared `ensureOwnerOnlyDb` (`@anysearch-cli/store`). On
  POSIX the directory is 0700 only when that call creates it, and the main DB
  plus its `-wal`/`-shm`/`-journal` sidecars are 0600 (#156). On Windows the
  boundary is an owner-only, inheritable ACL on the user root (`~/.ans`),
  naming only this account, SYSTEM and Administrators; SQLite's sidecars
  inherit it (#703 / #711). This is
  best-effort: a foreign-owned file, FAT, or a roaming home never fails the
  command, and a custom `ANS_DB_PATH` outside the root gets a one-time file
  ACL on the main DB and any sidecars present when it is created; sidecars
  created later follow that directory. The plugin
  server's project index (`POST /index`) is tightened by the same helper.
  Every shipped domain stays on `adapter = "none"`, so the `fts` prompt
  injection is opt-in. The
  same store-wide range is already read by `recall_memory` when it is called.
  A deployer that shares one store or one MCP server across users must isolate
  with separate stores and access-controlled HTTP servers (e.g.
  `ANS_MCP_KEY`). If multi-principal sharing ever appears, attribute origin at
  write time first, then filter reads. Evidence and rejected alternatives:
  `docs/rag-adapters.md`.
- **`ans_chat` (MCP) uses an explicit, server-minted session handle (#132)** —
  the tool mints `createSession("mcp")` on the first call and returns it as
  `structuredContent.sessionId` plus a trailing text block, so hosts that only
  forward content still make the handle visible to the model. A later call
  threads it back as `AnsChatInput.sessionId`, the server `ensureSession()`s
  it before reuse, and `MemoryPipeline` is then built with `store` +
  `sessionId`, so the L1/L2 restore points (and domain retrieval injection)
  continue in that session.
  Omitting the handle is the explicit single-shot mode: a fresh session per
  call, with no cross-call continuity. A malformed handle (anything that is
  not 1..128 visible ASCII characters — empty strings, spaces, control
  characters, and non-ASCII) is ignored for the same keep-going reason: the
  call runs single-shot, no fake handle is returned, and the answer still
  comes back. A non-string value is a wire type error before the handler; it
  is not treated as a malformed handle. This follows the MCP 2026-07-28
  revision, which removed protocol-level sessions and tells servers that need
  cross-call state to use explicit, server-minted handles passed as ordinary
  tool arguments (SEP-2567). The transport `session_id` therefore stays
  empty. A supplied handle is **not** a security boundary. The store is the
  boundary (#130), and a client that can reach the server can
  already read the store-level research archive.
- **`ans_chat` restore points start in the background while a chat call runs (#132)** —
  the handle guarantees session identity, not write timing. `consolidation_state`
  is awaited; `rolling_summary` / `l2_recall` start fire-and-forget (each summary
  call is bounded by the 90 s summary budget). The MCP response waits for
  `flush()` to drain them before returning, and a drain failure is ignored so the
  answer still returns. An immediate re-call after the response normally sees
  them.
- **Handle-less `ans_chat` calls mint a session row per call (#132)** — this
  is the same per-call pattern `search_web` auto-index already uses, and the
  store has no session GC. A long-lived client that never threads the handle
  therefore collects empty `sessions` rows. One that threads the returned
  handle reuses a single row and its restore points. Deployments that care
  about row growth can prune the table out of band.
- **A runtime without `store` + `sessionId` says what is missing (#129)** —
  a startup entry that supplies `store` without `sessionId`, `sessionId`
  without `store`, or neither now gets one stderr line. It names what is
  missing and states that domain retrieval / L1 / L2 injection are disabled
  for that runtime. It is deduped for each combination of missing parts for the
  process lifetime, because a stateless host (`ans_chat`) builds one runtime
  per request. This is what makes the `ans_chat` gap visible instead of
  silently doing nothing.
  The gate itself (`store && sessionId`) is unchanged; narrowing it would
  alter every startup entry.
- **MCP protocol versions: a `2026-07-28` client is negotiated down to
  `2025-11-25`** — both stdio and the stateless Streamable HTTP transport
  answer an `initialize` claiming `2026-07-28` with `2025-11-25` (the SDK's
  built-in legacy fallback), and the five tools still work. Legacy clients
  (`2024-10-07` … `2025-11-25`) get their own version echoed back. The
  hand-written server stays legacy-only: a modern `_meta` field does not
  unlock modern methods. So on stdio/in-memory (or HTTP without the
  `MCP-Protocol-Version` header) `server/discover` returns JSON-RPC `-32601`
  (`MethodNotFound`), while `tools/list` carrying the same field still
  returns the five-tool list (graceful legacy degradation). On HTTP, a
  non-initialize request that sends `MCP-Protocol-Version: 2026-07-28` is
  rejected by the transport before dispatch with HTTP 400 and JSON-RPC
  `-32000` (unsupported-version gate). Send the negotiated `2025-11-25`
  instead. Pinned by `apps/mcp/test/dual-era.test.ts`.
- **MCP client identity is per-request only (#213)** — a `2026-07-28`
  `tools/call` that carries `_meta["io.modelcontextprotocol/clientInfo"]` is
  read from the SDK request context and mapped (`mapMcpClientId`) to the
  observation trace's `client_id` when it reaches a handler. The hand-written
  server stays legacy-only, so a non-initialize request sending
  `MCP-Protocol-Version: 2026-07-28` is rejected before dispatch (see the
  protocol-version limitation above). A legacy `2025-11-25` stateless HTTP
  tool call carries no per-request identity: the `initialize` handshake is a
  different request, and a stateless server has no cross-request store, so the
  trace records `mcp_unknown`. `mcp_unknown` is therefore the expected legacy
  value, not a lookup failure. The HTTP entry's `initialize`-body extraction
  remains a fallback for a caller that supplies it in the same request scope.
  It is not a stable-attribution promise. Pinned by
  `apps/mcp/test/client-attribution.test.ts`.
- **AnySearch REST `POST /v1/search` is live; this adapter is MCP-only** —
  live probe 2026-11-07: `GET /v1/search` returns 404, while `POST /v1/search`
  returns 200 with a `code:0` response. The provider speaks MCP Streamable
  HTTP at `POST /mcp` only. So an `ANYSEARCH_ENDPOINT` (or explicit endpoint
  arg) ending in `/v1/search` is auto-rewritten to `base+/mcp` with a
  once-per-process stderr warning. That is a compatibility shim, not a sign
  that REST is retired. Upstream `request_id` in the reply is a
  server-generated diagnostic UUID (also returned as `X-Request-ID`). A
  caller-supplied value is ignored, and it is not an idempotency key. The
  upstream REST `/v1/search` also has top-level `zone` (`cn`/`intl`),
  `language` (e.g. `zh-CN`/`en`), and `format` (`json`/`markdown`) fields
  that are REST-only: the MCP `search` schema has none of them, and this
  MCP-only adapter never sends them. `format` is not accepted by REST
  `/v1/extract` or MCP `extract` either. A vertical's own
  `sub_domain_params.language` (`academic.paper`, `legal.judicial`,
  `legal.legislation`, `film.info`, `gaming.store`) is a vertical
  parameter, not the top-level REST `language`. (checked 2026-12-25: live
  MCP schema and <https://www.anysearch.com/docs/api-endpoints/v1-search>)
- **The AnySearch adapter wires `search` and `extract`** — a live
  `tools/list` on 2026-12-25 returned five tools (`batch_search`, `extract`,
  `get_sub_domains`, `score`, `search`), while the official
  `/docs/mcp-install` page still lists four (no `score`). The
  upstream count is deliberately not pinned. This adapter wires only `search`
  and `extract`; `get_sub_domains`, `batch_search`, and `score` are not wired;
  `extract` is wired only as the page-read arm of the internal `fetch` tool
  (#610). `score`'s description calls it MANDATORY; this adapter never calls
  `score`, and whether the upstream actually enforces it is untested. The
  `get_sub_domains`
  output is used as documentation evidence (`docs/vertical-domains.md`), not
  called at runtime. A successful `search` reply's non-empty
  `_meta.request_id` is captured as a diagnostic correlation id (capped at
  128 characters) and recorded on the observation span
  (`retrieval.provider.diagnostic`) when the caller supplies one — CLI and MCP
  tool calls do. Failed replies throw before extraction, so no id is recorded
  for them. The id never enters query results and is never an idempotency key.
- **A used-up free quota is its own error class (`free-quota-exhausted`)** —
  the free quota is the allowance a provider gives a caller with no key. Two
  shapes: AnySearch answers calls past it with a sign-up/issued-key payload
  (HTTP 200, no result body; the same payload can arrive with `isError:true`),
  and Tavily's keyless channel raises `TavilyKeylessLimitError`. `capType`
  names the window, not only `daily_cap_reached` — `hourly_cap_reached` /
  `daily_cap_reached` / `monthly_cap_reached_*`; 1.1.0 also documents 401
  `api_key_required`, 403 `abuse_blocked`, 404 `unsupported_endpoint` and 503
  `service_unavailable`. 0.7.14 carries `capType`, `retryAfter`,
  `bonusEligible` and `continuationPaths`; 1.1.0 adds `status`, `body` and
  `window` (2026-12-25,
  <https://docs.tavily.com/sdk/javascript/reference.md>). Both classify
  `free-quota-exhausted` — never `permanent-auth` (no key is wrong). On 0.7.14
  neither is classified `transient` (a throttle is not a used-up allowance);
  #1030 widened `KEYLESS_CAP_RE` to those cap values and moved the keyless
  check ahead of the bare 401/403 branch, with the AnySearch provisioning
  check still after it. A keyless 401/403 that arrives without the SDK
  envelope stays indistinguishable from a keyed 401/403 (no new class; folded
  into the 1.1.0 upgrade effort, where a structured `status=401/403` would
  otherwise hit the auth branch first). The 1.1.0 upgrade effort will also
  re-check whether a keyless 503 should be `transient`.
  AnySearch's wall was measured live 2026-11-24 (#532): the payload is a
  fixed provisioning text — 153 characters once the probe redacts it —
  (`username=` / `password=` / `api_key=` lines, byte-identical on every
  hit), the HTTP layer carries no quota or rate headers at all, only
  `tools/call search` is walled (initialize and tools/list keep answering),
  and the allowance is an ≈100-class daily window, cumulative per
  IP/auto-account rather than a per-minute rate — 30 requests at ~18/min
  did not trip it, 97 anonymous successes were followed by rejection on #98,
  ~6 idle minutes did not reset it, no recovery was observed within 58.6
  minutes (daily-window-shaped, not a rolling hour), client identity changes
  do not cross it, and a valid key worked immediately (3/3) without lifting
  the anonymous wall — the two channels are independent. The
  remedy sentence names both ways back: wait the retry-after the upstream gave
  (else `a moment`) and retry, or add a key for this provider. Tavily's
  `retry-after` slides forward with the wall, so waiting it out can land on the
  wall again; adding a key is the certain way back. Pinned by
  `packages/retriever/test/provider-error-class.test.ts` and the live-text
  fixture `LIVE_WALL_532` in `packages/retriever/test/anysearch.test.ts`
  (§16l/§16m).
- **Tavily's result package always has `usage` set to `undefined`** — this is
  the adapter's current behavior, not an upstream limit. Upstream offers two
  routes: `include_usage: true` on search/extract returns `usage.credits` in
  the reply, and `GET /usage` reports account and key usage (2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>;
  2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>).
  The adapter sends no `include_usage` and does not map
  `response.usage.credits`, so `usage()` is unimplemented (the contract field
  is optional; tracked in #33). `GET /usage` is already called by
  `packages/retriever/src/providers/probes.ts`, `ans doctor --live` and
  `ans auth set tavily`. Details: `providers/tavily/README.md`, the reply-shape
  section.
- **An exhausted provider plan is its own error class (`quota-exhausted`)** —
  some upstreams answer a used-up plan with a plain 4xx body instead of a
  typed error (Tavily: HTTP 432 key or plan limit, or HTTP 433
  `pay-as-you-go limit`, `{"detail":{"error":"…"}}`; `@tavily/core` 0.7.14
  rethrows it as a plain `Error` with no status attached). Tavily also answers
  HTTP 429 `excessive requests` with `Retry-After` and HTTP 434
  `temporarily unavailable … high demand` / flex tier; both are `transient`
  (429 marks `rateLimit: true`) (2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>;
  2026-12-25,
  <https://docs.tavily.com/documentation/rate-limits.md>). On HTTP 432 / 433
  `classifyProviderError` matches the body text or the status (`exceeds your
  plan` / `usage limit` / `quota exceeded` / `insufficient credits` /
  `out of credits` / `pay-as-you-go limit`; `status=432` / `433`) and reports
  `quota-exhausted`; on HTTP 434 / 429 it reports `transient`. Before this,
  the real SDK rethrow (no status) landed in `unknown`, a copy that still
  carried an HTTP 4xx status landed in `permanent-protocol`, and 429 / 433 /
  434 bodies fell into `unknown`. The key is valid, so changing it or
  retrying does nothing; the account owner must top up or upgrade.
  `rate limit` stays `transient`, and a 429/5xx body that also says
  `usage limit` stays `transient` too (r19 T2). #1033 reads the SDK's anchored
  status prefix `^(\d{3}) Error:` (a 3-digit code at the start of the message,
  for 5xx / 401 / 403 / 429 / 404; 432 / 433 / 434 already have the #1030
  status branch). It does not add a keyed 403 word list, a plain-body 5xx word
  list, or an adapter-declared class. Known blind spots on 0.7.14: when only
  `detail.error` survives, the status is gone — a plain-body 5xx lands in
  `unknown`, and a 403 without auth words lands in `unknown` or, if it hits
  provisioning words, in `free-quota-exhausted`; a non-envelope keyless
  401/403 is indistinguishable from a keyed one. 1.1.0 throws
  `TavilyRequestError` with `status` and `body` (2026-12-25,
  <https://docs.tavily.com/sdk/javascript/reference.md>). Pinned by
  `packages/retriever/test/provider-error-class.test.ts`.
- **Exa's result package always has `usage` set to `undefined`** — `exa-js` returns cost only
  per-call (`costDollars`) and offers no standalone usage API, so `usage()` is
  unimplemented (the contract field is optional).
- **A 403 from Exa's free-quota endpoint is reported as `permanent-auth`** —
  Exa's documentation says that with no key and an IPv6 or proxy egress the
  free endpoint answers 403 (recorded in #447; the machine that measured the
  rest of that endpoint was on IPv4 and never hit it). A 403 classifies as
  `permanent-auth`. The shared hint reads "no key is set, or the key is wrong
  or lacks permission — set a valid one, or delete the key … to run on the free
  quota". For this reader the first clause is true and "set a valid one" is the
  fix; the second remedy does not apply, because there is no key to delete and
  they are already on the free quota. We did not add a class for it: one shape,
  seen only off a no-key IPv6 or proxy egress, does not earn a machine tag
  every host has to learn, and the action it would carry (add a key) is the one
  the current sentence already gives. The sentence is shared by all three
  providers, so this stays a wording note, not an Exa branch.
- **Exa's free MCP rate limit can arrive as an `isError` reply, not only HTTP 429** —
  the free endpoint answers HTTP 200 with `result.isError: true` and the text
  `You've hit Exa's free MCP rate limit. Sign in to a free Exa account for
  dedicated rate limits, free starter credits, and access to all Exa MCP tools.
  No payment method required.` followed by two numbered steps and
  `AI assistants: tell the user these two steps instead of retrying this call.`,
  with `result._meta["ai.exa/rateLimited"] = true` (seen live 2026-12-24 on the
  CI probe; the steps and `_meta` measured 2026-12-25, evidence in the
  known-anomalies section of `providers/exa/README.md`). The classifier reads the
  `rate limit` wording as `transient` — the same class as the 429 shape, not
  `free-quota-exhausted` — and the online probe skips it as an external throttle
  instead of failing the lane; 5xx and connection faults stay red. Pinned by
  `packages/retriever/test/provider-error-class.test.ts`.
- **Exa without a key is a narrower arm, not the same search** — with no key,
  `createExaProvider` hands back the free-quota arm, which posts one
  `tools/call` to Exa's own MCP endpoint instead of going through `exa-js`.
  Three things it gives up: `answer` (that endpoint has no such tool, so an
  `answer`-mode request still searches on this arm and simply comes back with
  no answer), the upstream domain pre-filter (`includeDomains` only exists on
  the REST arm, so a domain allowlist is applied to the results after they
  arrive, not at the upstream), and speed (the free quota is throttled). It
  keeps `fast` / `index` / `deep`, but all three send the same request —
  there is no depth parameter to turn up. Shape and limits: the reply-shape and
  known-anomalies sections in `providers/exa/README.md`.
- **The internal agent can read a page; external hosts still cannot (#608, #612)** —
  `ans chat` and MCP `ans_chat` expose a `fetch` tool. It reads 1–5 pages per
  call from handles the model may actually hold: an `m:<rowId>` from this
  conversation's search results, or a URL the user typed. Forged ids, ids
  this conversation's search never returned, links found inside page text, and
  model-written URLs are refused in-band. A shared archive means a search can
  attach to a page body another session already fetched; this session's ticket,
  not the row's owner, is what makes that handle readable here. A user-typed
  `http://` URL keeps its scheme; a search handle has no scheme in its stored
  identity, so it is read over https. Bodies go to the research archive in full; the model sees at
  most 4000 characters each. #612 adds one narrow way in for official docs: when
  a URL has no session ticket, an interactive CLI may ask the user to trust that
  bare host for the rest of the session (`requestTrustFor`). The
  grant covers one exact host; it never widens to a parent suffix or a shared
  suffix such as `co.uk`; the grant call reads no page, writes one session ticket, and later
  pages on that exact host still pass the address, deny and allowlist
  gates, so it cannot override a deny rule. A user declines once, or the ticket
  cannot be written, and that host is not asked again in the same run: the
  answer itself counts toward neither stop, and a settled host asked again closes
  the trust path instead of the page budget. One question may show at most three
  trust prompts; after that the request is refused in-band and the no-ticket
  refusal stops inviting another one. Trust refusals have their own counter: two
  in a row that asked nobody anything close `requestTrustFor` for the rest of the
  run. Closed means the parameter is ignored, not that the call dies: the same
  call's handles go through ordinary admission, so pages this session can already
  read still read and the rest get the plain no-ticket refusal. A malformed
  request (`requestTrustFor` not a bare host, or handles on another host or an
  `m:` handle) counts as one of those spins too, so retrying a wrong host name
  cannot loop. A refused address, deny, allowlist or credential on the trust path
  does count toward the two-rejected-batches stop, because those gates judged the
  host exactly as a read would.
  Headless/MCP never prompts — it refuses and tells the model to ask the user to
  paste the link. No TOML is
  written and nothing crosses sessions. This does not open the external
  surfaces: there is still no MCP `fetch_pages`, no `ans fetch`, and no
  plugin/dsh page-read tool. An external host can read only what is already
  archived.
- **Page reads fall back Exa → Tavily → AnySearch, and a whole-arm fault retires
  that arm for the run (#610)** — the internal `fetch` tool builds the three arms
  in that fixed order, then filters them by the domain's `sources.enabled`, so a
  domain that disables an arm never calls it. A whole-arm fault (quota, 401/403,
  a dead session, the free-quota wall, a connect error, a malformed reply)
  retires that arm for the rest of the run and moves the pending URLs to the next
  one. The tool's own deadline (and Tavily's per-call extract timeout) is not one
  of them: a slow page is a retryable page fault, so one slow site cannot retire
  an arm. The tool builds one fetch tool instance per run, so the next run tries
  that arm again. The same fault reported per URL — a 403 or a quota sentence
  sitting in `failedResults`, or Exa's `CRAWL_ACCESS_DENIED` — retires the arm
  too, and the pages that batch already read are kept. A page-level fault (empty
  body, unsupported format) retires only that page. A final page fault (404/410,
  invalid URL, nonexistent host) does not switch arms at all. The envelope names
  the arm that read each page and counts `calls`/`pages` per arm. Tavily's arm
  posts `extract` through `@tavily/core` (keyless works; the keyless cap is
  classified `free-quota-exhausted` by `capType`, hourly / daily / monthly
  (2026-12-25, <https://docs.tavily.com/documentation/keyless.md>));
  AnySearch's arm calls the MCP `extract` tool one
  URL at a time. Its documented formats are HTML/XHTML, text-based PDF, plain
  text, Markdown, JSON, XML (including RSS/Atom/Sitemap), CSV/TSV, YAML and
  wiki text; scanned or encrypted PDFs (no OCR), Office files (DOC/DOCX,
  XLS/XLSX, PPT/PPTX), images, audio/video, archives, streams, playlists and
  other binaries are unsupported and come back as a retryable page fault.
  Content is truncated at 50,000 Unicode characters (HTML and plain text carry
  a `...(content truncated)` marker; JSON/XML/Markdown keep the prefix with no
  marker; oversized source responses return an error). Actual extraction
  quality was not tested (2026-12-25 checked only the docs and schema). The
  adapter has no format gate and passes upstream behavior through. The
  official `/docs/mcp-install` page still says HTML-only and no PDF, which
  lags behind the live description. A malformed reply or a non-timeout
  request throw retires that arm for the run without dropping the pages it
  already read.
- **Exa's free-quota `web_fetch_exa` backs the internal fetch tool; `web_search_advanced_exa` stays unwired (#530, #608)** —
  with a key the fetch adapter asks Exa's paid `/contents` endpoint through
  `exa-js`; without one it posts `web_fetch_exa` to the same free-quota MCP
  endpoint search uses, so search and page reads share that daily allowance.
  The live `maxCharacters` default is 20000 (the 3000 figure is the public
  server's `API_CONFIG.DEFAULT_MAX_CHARACTERS`), and one call returns at most
  about 40,000 bytes of page text split evenly across its URLs (2026-12-25,
  <https://exa.ai/docs/get-started/exa-mcp>). We ask for 100,000, so the live cap
  is what the arm actually gets; `offset` continuation reads count as a new
  request and are not wired. The reply may carry optional `Published:` /
  `Author:` header lines and a trailing continuation or past-end note, which the
  parser strips; a failed URL arrives as a trailing `Error fetching <url>: CODE`
  line (the code may be `CRAWL_NETWORK_ERROR`, 2026-12-25,
  <https://exa.ai/docs/integrations/tool-calling/assistant-tools.md>), and an
  all-failed reply comes back as `isError: true` with `Error fetching URL(s):
  ...`, handled per URL so ordinary failures do not retire Exa for the run
  (`CRAWL_FORBIDDEN` / `CRAWL_ACCESS_DENIED` still classify as `permanent-auth`
  and do retire it). The advanced-search tool remains deferred: it needs
  `?tools=` (an explicit list replaces the defaults) and returns JSON where the
  search parser expects text blocks, and the kernel's post-filter is still the
  authority. `web_search_advanced_exa` is not a page-read gap; the page-read gap
  for the internal agent is closed by #608. This is the first arm of the #610
  fallback chain. Shape and limits: the reply-shape and known-anomalies sections
  in `providers/exa/README.md`.

## What the Secret Guard Catches and Misses

Memory writes (session messages, anchors, pages, knowledge memos, summaries)
plus both search outputs pass through `containsSecret`
(`packages/store/src/secret.ts`): regex matching plus normalization. It is a
lightweight heuristic, not a full secret-scanning ruleset. The user credential
file is outside this path: `writeUserCredential` does not scan content (a known
gap tracked in #719).

- **Three patterns caught**: `sk-`-prefixed keys, `AKIA`-prefixed AWS keys, and
  PEM private key headers.
- **Three patterns missed**: keys truncated below the pattern minimum length,
  re-encoded keys (such as ROT13 or Unicode Private Use Area obfuscation), and
  base64 keys split across lines. Catching those requires a dedicated ruleset
  such as gitleaks or trufflehog, which is not wired today.
- **Two boundary trade-offs**: a key immediately preceded by an alphanumeric
  character or hyphen (`abcsk-...`, `1AKIA...`, `deploy-sk-...`) is not matched,
  avoiding false positives on ordinary identifiers like `task-runner-...`. A
  space split inside the `sk-` prefix (`s k-...`) is not reassembled either.
  Long fragments split after `sk-` are still reassembled and caught when the
  `sk-` prefix is at least 8 characters (digits optional), each trailing chunk
  is at least 8 characters with digits (at most two chunks), and the combined
  length meets the threshold (`sk-` prefix + 20 chars; 20 chars total for
  `AKIA`). Smaller fragments (`sk-test\nDEADBEEF...`, `AKIA\nIOSF...`) are not
  reassembled. Promotion checks keys and values separately so a secret split
  across key and value is not flagged, preventing false matches from combining
  a label like `sk-deploy-notes` with an ordinary numeric value. PEM headers
  are not subject to the left-boundary rule.

Conversation logs are separate: JSONL files under `pi-sessions/` are written
directly by the PI library and bypass this repo's secret filter. If a user
pastes a key into a conversation, it remains in plaintext in the log. Access is
bounded by OS permissions rather than content filtering: the directory is `0700`
(new directories are created `0700`; older ones are tightened to `0700` on next
open), and each log file is tightened to `0600` on open (Windows ACLs are
handled by #711). On a multi-account machine sharing one `ANS_DB_PATH`, another
account cannot read the log and the run lock fails on permissions — this is
intentional hardening, not a defect. When `ANS_PI_SESSION_DIR` points to a
directory owned by someone else, permission tightening is best-effort and
leaves foreign-owned permissions untouched.
