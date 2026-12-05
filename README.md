# anysearch-cli

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-dark.svg">
    <img src="./docs/assets/readme/hero.svg" width="100%" alt="anysearch-cli: search, research, and memory for agents, behind a domain allowlist that actually holds">
  </picture>
</p>

**English** | [简体中文](README.zh-CN.md)


[![npm](https://img.shields.io/npm/v/@anysearch-cli/cli)](https://www.npmjs.com/package/@anysearch-cli/cli)
[![ci](https://github.com/Xxx91n/anysearch-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/Xxx91n/anysearch-cli/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/Xxx91n/anysearch-cli)](LICENSE)

A vertical-domain information specialist CLI: put search, research, memory, and knowledge into one agent.
- Uses FTS5 for recall
- Uses RRF to merge results from multiple sources
- Ships with an MCP server that automatically indexes results
- A domain allowlist that actually filters the search results it returns (when one is configured; provider-written answers are not filtered)

## Quickstart

```bash
npm i -g @anysearch-cli/cli
ans doctor                                          # layered self-check: install / capability / host / data, each line ready·unconfigured·unchecked·failed
ans doctor --live                                   # same, plus one free-surface call for every provider that has a key: does this key still work? (no search runs, no quota spent)
ans search "tokio JoinSet rust"
ANS_DOMAIN=docs ans search "tokio JoinSet rust"     # search inside the docs domain only

# optional: add vector search, never installed automatically
npm i -g @anysearch-cli/embedding
```

`ans doctor --live` probes only the providers that hold a key. A provider with no key stays
`unconfigured` and is not probed: doctor does not verify the free-quota path. The reason is recorded
as a `Design:` note beside the probe skip in `runDoctor` (`doctor.ts`), and the probe contract itself
sits in `probes.ts` (`PROBES`).

The complete product includes `ans`, `ans-mcp`, `ans-plugin-server`, and the
`ans-hook-*` commands, plus domain and host configuration resources. Use
`ans --installation` (or any of those commands with `--installation`) to see
the build commit, version, installed path and entry role. `ans mcp` starts the
MCP entry from this same installation; each entry runs in its own process.
Vector search remains optional.

## Post-install: Optional Vector Search

`@anysearch-cli/embedding` is an optional peer dependency (peer-optional). Without it, the CLI runs FTS-only.
After installing it (with npm or pnpm), first verify that it is actually active, then backfill vectors for existing records:

```bash
ans doctor                    # "vector arm：present ..." means it is active
ans memory backfill-vectors   # backfill vectors for existing rows; downloads the model on first run (~130 MB)
```

- The model downloads from huggingface.co on first use and caches in `~/.ans/models`
(override the location with `ANYSEARCH_MODEL_CACHE`).
- On offline machines, you can copy an already populated cache directory from a connected machine. After uninstalling this package, the CLI falls back to FTS-only without crashing, and `ans doctor` reports that row as 未配置 (unconfigured, not a failure).

## Requirements

- Node.js >= 22.19.0
- pnpm 11.24.0, pinned; corepack automatically reads `packageManager`
- Searching needs at least one reachable provider (`ans recommend` only reads local domain configs and needs no key):
  - `EXA_API_KEY`: Exa, supports domain filtering; without a key it also runs on the free quota.
  - `TAVILY_API_KEY`: Tavily, supports domain filtering; Tavily also runs on the free quota by default.
  - `ANYSEARCH_API_KEY`: anysearch MCP, optional; the free quota works too, but cannot pre-filter by domain.

### Enter a key once: `ans auth set`

```bash
ans auth set openai            # typing is hidden; stored once
ans auth list                  # what is stored, and which provider/endpoint each key is bound to
ans auth remove openai         # drop that entry
ans auth repair                # a broken file: keep the keys it can still give up, drop only the bad record
```

- Stored in `~/.ans/credentials.json`. It is **plain text** — not encrypted, not a system keychain — and the file says so itself.
- Every entry on this machine and account reads it, including a GUI host that inherits no shell environment. That is why one entry is enough.
- An explicit env value still wins: `ANS_LLM_API_KEY`, or the provider's own `*_API_KEY`.
- Each entry is bound to one provider; a model key is also bound to the endpoint it was entered for. Change the endpoint or the provider and the key is not sent — enter it again.
- A broken file (not JSON, wrong shape, one unreadable record) is never rewritten by `set` or `remove`: both refuse and name the file, and `ans auth` marks every provider it cannot see as `[BROKEN]` instead of `not set`, exiting 1. `ans auth repair` is the way out: it keeps the records it can read and drops only the ones it cannot.
- Access protection is established and then checked on the platform's own terms: mode 600 on POSIX, a parsed Windows DACL on Windows (a POSIX mode is never accepted as a stand-in). If protection cannot be established, the write fails instead of landing a readable copy. The user root itself (`~/.ans`) gets one inheritable owner-only boundary on Windows, so the databases and their SQLite sidecars inherit it; the database and the installation token are best-effort — a failure warns once and `ans doctor` reports it, but never blocks the command.

## Domains & Abstain

A *domain* is a TOML file under `<project>/.ans/domains/` (or `ANS_DOMAINS_DIR`;
    a `domains/` left at the project root is still read until the next run moves it in).
It declares which providers this domain uses, along with an authoritative allowlist `urlAllowlist`.

```bash
export ANS_DOMAIN=docs      # select active domain
```

Filtering happens in two steps:

1. **Step 1: pre-filter before search**: if a provider declares it supports domain filtering, we pass the allowlist straight to it
   (`tavily` hard-filters via `include_domains`, `exa` uses `includeDomains`). For providers that do not support it
   (such as `anysearch`), we do not pass it and wait for step 2; we never pretend a provider can filter.
2. **Step 2: post-filter after search, which has the final say**: when providers return results, the retrieval engine drops any URL not on the allowlist before merging results and tagging sources. Deny rules take priority. Allowlist entries cover both the domain itself and its subdomains.

Filtering only runs when the effective allowlist is non-empty. A domain TOML without `urlAllowlist` normally returns unfiltered results (the dev-only `ANS_URL_ALLOWLIST` override can still add hosts when `ANS_ALLOW_ENV_OVERRIDE` is on). If `ANS_DOMAIN` names a domain that cannot be found, search falls back to every provider and turns the allowlist off too, so verify the domain name and the TOML first.

When filtering leaves zero results, `ans` may **abstain** — but only when it can say why: either the gate dropped results, or every provider was asked and none failed. It is a normal result, not an error:

```text
abstain: no results came back for cold domain (pre-filtered 0, post-filtered 0, gate pre)
```

- Default exit code is **0** (abstaining counts as a successful run). When you pass `--fail-on-abstain`, automation gets a dedicated exit code **3**.
- Zero results that are not an abstain are failures: when every provider failed, or some failed while the rest returned nothing, `ans` exits **1** and names the failed arms instead of blaming the domain policy.
- `--json` includes `abstain: { abstain: true, reason, domain, preFiltered, postFiltered, gate }` when the marker is set, and `outcome` (`answer` / `abstain` / `empty` / `failed` / `cancelled`) on every search.
  MCP tools put the same abstain object in `structuredContent.abstain`, and `isError` stays false.
- Every domain search writes two audit events into the run trace: `retrieval.domain_filter.pre` and
  `retrieval.domain_filter.post`.
- For `research_web`, the abstain marker describes only the last round; earlier rounds may already have results.

> Exit codes: `0` ok or abstain · `1` generic failure, or zero results that are not an abstain · `2` usage error · `3` abstain under `--fail-on-abstain` · `4` refused because an upgrade paused new tasks (`ans upgrade cancel` ends the pause).

### Writing domain descriptions (`ans recommend`)

```bash
ans recommend "<free text>"
```

- Ranks domains using BM25 over **`name` + `description` only**
(adds vector search if `@anysearch-cli/embedding` is installed; falls back to FTS-only without it).
- It outputs the top 3 candidates along with a confidence score. High confidence suggests `ans domain <id>`; low confidence lists candidates with a machine-readable explanation of why nothing was recommended. It never switches domains on its own. The description decides when the model picks this domain, so write it like this (community reports and arXiv 2604.04323 both found that vague descriptions silently fail to trigger):

- Clearly state **what this domain does** and include **concrete nouns users actually type**: tools, formats, sites (such as `MCP spec / TypeScript tsconfig / pnpm settings`), using fewer adjectives.
- Add **key trigger words** that distinguish it from neighboring domains. Avoid negative phrasing like "not domain X" — every word in the description gets indexed, and it cannot understand negation.
- Keep it to one line, ≤ ~250 characters (matching the character limit for descriptions in agent skill registries). Keep `name` short and direct; both fields go straight into the index.

> Domains can also inject internal data into the agent's context through `[rag] adapter`: `none` (default), `note` (legacy fixed text), or `fts` (real FTS5 memory recall with provenance tags). See [docs/rag-adapters.md](docs/rag-adapters.md).

### Installing Agent Skills (`ans skill`)

```bash
ans skill install /path/to/checkout/apps/plugin/skills/ans
ans skill validate             # validate all installed skills; optionally pass one name
ans skill list
ans skill uninstall ans

# project scope: add --project to each command
ans skill install /path/to/checkout/apps/plugin/skills/ans --project
ans skill validate --project
ans skill list --project
ans skill uninstall ans --project
```

`ans skill` only copies a directory inside a local Git checkout (one that contains a `SKILL.md`) into `skills/synced/`,
recording its source and commit. It is not a package manager and does not execute skill code. Locking, manifests, and cleanup live in `apps/cli/src/skill-store.ts`.
`skills/synced/` is AnySearch's own managed directory: it is not an agent's skill directory, `ans skill install` does not place a skill into any agent's skill directory, and we know of no agent that reads it.

`install` and `validate` check the [Agent Skills spec](https://agentskills.io/specification) rules this repo enforces, plus a few house rules: the frontmatter is a YAML mapping, `name` is 1–64 lowercase letters/digits with single hyphens (not a Windows device name), `description` is 1–1024 characters, and the body stays under 500 lines. A description that never says when to use the skill is not rejected: all three print a `note` and carry on. A source folder may carry any name (a cloned repo usually does); `ans skill validate` and `node scripts/check-skills.mjs` — which checks every `SKILL.md` in this repository — also require `name` to equal its directory.

**Installed does not mean active.** These commands never touch domain TOML files:
- **What `[skills].active` names**: skill keys declared in the domain TOML (shipped domains list runtime tags like `search`, `doctor`, `research`), not an auto-loader for `skills/synced/` directories.
- **What `[skills.toolRequires]` is**: a reserved optional skill-to-tool filter (`filterAgentTools` keeps `hooks.toolWhitelist ∩ (∪ toolRequires[active] ∪ {search})`). No shipped domain declares `toolRequires`; when omitted, `hooks.toolWhitelist` alone filters tools and `[skills].active` does not change runtime behavior.
- **What an install does and does not do**: `ans skill install` copies the skill directory (with `SKILL.md`) into `skills/synced/` and records it in `installed.json`; `PiAgentRuntime` runs with `noSkills: true` and never reads that directory. To let `[skills].active` filter runtime tools for a skill, declare both `[skills].active` and `[skills.toolRequires]` in the domain TOML. That filter decides which tools the runtime offers; it does not make any agent read `skills/synced/`.

**To use an installed skill in an agent**, copy the skill's own folder — all of it, not only `SKILL.md`, and not the whole `skills/synced/` folder — to the place that agent's current official documentation names. `ans skill` does not do this copy for you.

`ans skill` and `ans host` are two separate things. `ans skill` is the skill installer: it manages the skill folders you bring, under `skills/synced/`. `ans host connect` writes AnySearch's own wiring into a host — MCP registration and hooks, and for the instruction hosts one read-only `SKILL.md` that teaches the agent the `ans` CLI (see the "Verified Agent Hosts" section below).

## Provider Connections & Capabilities

The per-provider capability table — upstream transport, wired features, answer mode, domain pre-filter, vertical routing, cancellation behaviour and usage endpoints — is in the [upstream provider transport matrix](docs/mcp-server.md#upstream-provider-transport-matrix).

## AnySearch Vertical Domains

AnySearch also provides a separate **vertical routing** axis. You can pass it per query or configure it in the domain TOML. It is completely separate from hostname allowlists and has nothing to do with `urlAllowlist`.

- Query-level arguments: `verticalDomain` / `verticalSubDomain` / `verticalParams` on `search_web` / `research_web`; CLI flags `--vertical-domain` / `--vertical-sub-domain` / `--vertical-params '{"k":"v"}'`. Passing query-level arguments replaces the TOML defaults completely without deep merging.
- Repo defaults: `[sources] vertical = { domain = "finance" }`. `sub_domain` is optional here, but parameterized tags like `calendar` must receive `sub_domain_params` (`--vertical-params`) at query time, or upstream will reject them.
- Provider capability checks: only providers declaring `verticalDomainSupported` (currently only anysearch) receive `domain` / `sub_domain` / `sub_domain_params`. Other providers do not receive them, proceed with a normal query, and are listed under `anysearch.vertical.degraded` in the `retrieval.vertical.pre` audit event. Dropping this hint never causes an abstain.
- Audit: each vertical search writes one `retrieval.vertical.pre` audit event, recording parameter key names only, never values. Matching results carry `extra.vertical` for machine consumption.

For the full vocabulary and live upstream test results, see [docs/vertical-domains.md](docs/vertical-domains.md).

## MCP Server

```bash
npm i -g @anysearch-cli/cli                     # includes ans, MCP and hook commands
ans-mcp                                         # stdio transport (default)
ans-mcp --transport http --port 3001            # Streamable HTTP (localhost-only)
```

When running from source, the same entry point is:
`node apps/mcp/dist/index.js [--transport http] [--port <n>]`.

Five tools: `search_web`, `research_web`, `recall_memory`, `query_knowledge`, and `ans_chat`.
`ANS_DOMAIN` scopes the server via process environment variables: export it explicitly when starting `ans-mcp` directly; `ans mcp` inherits the domain selected in the CLI. Tools never write to stdout, keeping the protocol channel clean.

For tool arguments, `isError` / empty result / abstain semantics, both transports, environment variables and authentication, the `ans_chat` session ID, how both protocol generations are handled, and upstream provider details, see the specification reference in [docs/mcp-server.md](docs/mcp-server.md).

## Upgrading: preflight before replacing files

```bash
ans upgrade status                 # read-only: who is still working, what this host cannot confirm
ans upgrade wait --timeout 120000  # pause NEW tasks, wait for accepted work to finish
ans upgrade cancel                 # give up on the pause and admit new work again
ans upgrade dismiss <taskId> --reason "..."   # acknowledge a row nobody can finish
ans upgrade prune --dry-run        # how many rows a prune would remove, per table
ans upgrade prune                  # snapshot first, then delete rows older than 30 days
```

While a pause is in effect, new paid/work requests are refused on the spot — the
CLI exits **4**, MCP tools return `errorKind: "upgrade-in-progress"` — and they
are **not queued or replayed**. Status, diagnostics, the upgrade commands
themselves, and the tail work of requests already accepted keep running.
`wait` exits 1 and names every remaining blocker instead of claiming success,
and it never reports the program as updated: replacing files is a separate step.

A PID or a heartbeat is not proof that a task finished. A row whose owner this
host cannot confirm stays a blocker until a human runs `upgrade dismiss`.

`task_records` and `process_records` both grow with every command, hook write and
service start, so `upgrade prune` bounds both. Open task rows are never deleted
(they are the blocking criterion); rows finished more than 30 days ago are, in
both tables. An open process row is deleted only when this host can prove its pid
is gone AND the row is past that same window; a row whose pid is still in use
stays, because that number may belong to something else by now. A prune snapshots
the database before it deletes anything and prints where the snapshot is, so a
run with nothing to delete leaves no snapshot behind. Pruning never runs on its
own.

## How It Works

How a single search works: providers fan out to query in parallel, results are filtered by domain, merged, and saved to the database.

```mermaid
flowchart LR
    U["ans CLI · ans-mcp"] --> Q["Parallel fanout"]
    Q --> T["tavily"]
    Q --> E["exa"]
    Q --> A["anysearch"]
    T & E & A --> G{"Domain filter<br/>pre + post urlAllowlist"}
    G -->|"kept"| F["RRF merge + source tagging"]
    G -->|"dropped"| X["URLs outside allowlist"]
    G -->|"none left"| Z["Abstain — normal result when the gate is the reason"]
    F --> S[("store<br/>FTS5 memory + run traces")]
```

## Verified Agent Hosts

| Host | Version | Verified scope | Status |
|------|---------|----------------|--------|
| CodeBuddy Code | 2.151.0 | `mcp.json` registration + `.codebuddy/settings.json` hooks | Live-tested · [doc](docs/codebuddy-integration.md) |
| Claude Code | 2.1.251 | `.mcp.json` registration + `.claude/settings.json` hooks + plugin skeleton | Live-tested · [doc](docs/claude-integration.md) |
| Codex CLI | 0.142.5 | `config.toml` MCP registration + `.codex/hooks.json` hooks | Live-tested · [doc](docs/codex-integration.md) |
| Antigravity CLI (`agy`) | 1.2.5 | named-hook map `hooks.json` (5 events passed via argv) | Live-tested (partial scope) · [doc](docs/antigravity-integration.md) |
| Antigravity IDE | 2.12.2 | `.antigravity/rules/anysearch.mdc` fallback | IDE host does not execute hooks (reproduced) · [doc](docs/antigravity-integration.md) |
| DeepSeek Harness (`dsh`) | 0.2.2-rc.1 | native registration (`ctx.tools`) + `dsh-plugin` Cordis bundle | Live-tested (web UI + live reload) · [doc](docs/deepseek-harness-integration.md) |

"Verified" means tested end-to-end on a real host and captured in full conversation logs (`stream-json`), not just matching interfaces on paper. Full scopes, dates, and probe evidence are documented in each integration guide.

WindSurf and Kiro are instruction hosts: `ans host connect windsurf` or `ans host connect kiro` writes a read-only `SKILL.md` that teaches the `ans` CLI, with no MCP registration and no hooks. Neither has been live-tested yet.

## Known Limitations

| Limitation | Impact |
|------------|--------|
| macOS exit-time `libc++abi` aborts | Root cause is calling `process.exit()` while native objects are still alive, not a leaked sqlite handle. Store exits now close handles and let the event loop end naturally, and macOS is back in the blocking `ship-gate` checks. As long as a forced exit happens with live native objects, it can still abort; `macos-spillover-probe` keeps running as a non-blocking warning check |
| The `anysearch` provider cannot pre-filter domains | Its MCP `domain` parameter is an enum for vertical routing, not a hostname allowlist. When an allowlist is configured, it can only filter after results return |
| The `anysearch` adapter only wires `search` | `get_sub_domains`, `batch_search`, `extract`, and the live-but-undocumented `score` are not wired. Upstream tool count is not pinned (official docs list four tools, while the live endpoint has also returned `score`). A successful `search` reply's `_meta.request_id` is only diagnostic data in run traces, recorded only when the caller supplies a span; failed replies record nothing. It never enters results and cannot be used as an idempotency key |
| Exit-time `libc++abi` aborts may mask the abstain exit code | Automation must read the structured abstain marker (`--json` / `structuredContent.abstain`) instead of relying on the exit code alone |
| `rag.adapter = "fts"` is not enabled on any shipped domain | All three shipped domains stay on `adapter = "none"`. To enable it for a domain, configure it explicitly (#130) |
| `query_knowledge` only retrieves when the active domain enables `rag.adapter = "fts"` | It reads the store-wide shared research database through the domain retrieval adapter registry (#155). `none` and `note` return explicit empty results. Shipped domains are all `none`, so default installations answer empty |
| Omitting `[rag]` is not the same as `adapter = "none"` | The `rag` section replaces the whole section when declared: derived domains inherit their base domain's adapter/note, and inheritance chains without any adapter fail validation |
| `rag.adapter = "fts"` reads the **store-wide shared** research database, not the current session | This is an intentional boundary (#130): the store is the unit of isolation; sessions and domains are sub-scopes under it. Shipped domains default to `none`, so `fts` injection must be enabled manually (`recall_memory` already reads this same store scope) |
| MCP protocol versions: `2026-07-28` clients negotiate down to `2025-11-25` | stdio and stateless Streamable HTTP `initialize` return `2025-11-25` to modern clients, and all five tools work normally; older clients get their own version echoed back. Hand-rolled paths only support the legacy version: under stdio or in-memory (or HTTP without the `MCP-Protocol-Version` header), `server/discover` with a modern `_meta` returns `-32601`, and `tools/list` falls back to the legacy five-tool list. On HTTP, non-initialize requests carrying `MCP-Protocol-Version: 2026-07-28` are rejected before dispatch by the transport layer (HTTP 400 / JSON-RPC `-32000`); use the negotiated `2025-11-25`. See [docs/mcp-server.md](docs/mcp-server.md) |
| MCP client identity is only valid within a single request | A `2026-07-28` `tools/call` carrying `_meta["io.modelcontextprotocol/clientInfo"]` records the mapped `client_id`; legacy `2025-11-25` stateless HTTP calls have no per-request identity and record `mcp_unknown`. Extracting at `initialize` time is a fallback, not a cross-request guarantee |

Full record: [docs/limitations.md](docs/limitations.md).

## Why It's Designed This Way

- **Vertical domains**: a domain is just a TOML file with a strict, authoritative allowlist `urlAllowlist` enforced by the retrieval engine, not a prompt wish hoping the model plays along.
- **Say so when there are no results**: when the gate is the reason, it abstains cleanly instead of making up answers.
- **When something breaks, skip it**: when hooks, providers, or optional components fail, they get skipped so they never crash the host agent.

## For Contributors

- `GLOSSARY.md`: authoritative domain glossary (read this first)
- `docs/mcp-server.md`: MCP server specification reference (tools, semantics, transports, environment variables, and auth)
- `docs/rag-adapters.md`: domain retrieval adapter configs (`none` / `note` / `fts`), injected content, and size limits
- `docs/limitations.md`: complete record of known limitations
- `docs/upgrade.md`: 换版本的四步（`status` → `wait` → 装文件 → `finish`）、两个版本为什么分开报、旧的多包安装怎么换
- `docs/agents/`: conventions for domain docs and GitHub issue tracker
- Repository layout: `packages/kernel` (engine) · `packages/store` (FTS5 memory, run traces, URL policy) · `packages/retriever` (provider adapters + RRF) · `apps/cli` · `apps/mcp` · `apps/plugin` (host hooks)
- Run single-package tests with `node --import tsx --test`; the full pre-release check is `node scripts/ship-gate.mjs` (no uncommitted changes, test suite, packaging, install verification, MCP initialize, startup when a component is broken)
- Governance: `AGENTS.md`, `docs/agents/`

Build from source:

```bash
git clone <this repo> && cd anysearch-cli
pnpm install --ignore-scripts --node-linker=hoisted   # better-sqlite3 uses prebuilt binaries, no node-gyp; hoisted avoids Windows EPERM
pnpm build
node apps/cli/dist/index.js doctor
ANS_DOMAIN=docs node apps/cli/dist/index.js search "tokio JoinSet rust"

# machine-readable output (includes sufficiency check, source tags, and abstain)
node apps/cli/dist/index.js search "..." --json
```

The source MCP command uses the complete product's build outputs. Before its first run, and after changing MCP or hook sources, build the product before starting it:

```bash
pnpm -C apps/cli build
pnpm -C apps/cli dev mcp --help
```

The CLI resolves to `ans` when installed globally or linked. Inside the repository, `node apps/cli/dist/index.js` is the exact same entry point.
