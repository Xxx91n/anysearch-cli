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

A vertical-domain information CLI that puts search, research, memory, and knowledge into one agent:
- Local FTS5 recall with optional vector search
- RRF ranking across multiple providers
- Built-in MCP server that indexes results automatically
- A domain allowlist enforced in code (when configured; provider-written answers are not filtered and are marked unverified)

## Quickstart

```bash
npm i -g @anysearch-cli/cli
ans doctor                                          # layered check: install / capability / host / data
ans doctor --live                                   # also probe every provider that has a key (no search quota spent)
ans search "Model Context Protocol"
ANS_DOMAIN=docs ans search "TypeScript tsconfig"    # search inside the docs domain allowlist only

# optional: add vector search (never installed automatically)
npm i -g @anysearch-cli/embedding
ans memory backfill-vectors                         # caches the ~130 MB model in ~/.ans/models
```

The package ships `ans`, `ans-mcp`, `ans-plugin-server`, and `ans-hook-*` commands together. Run `ans --installation` on any of them to see its version, build commit, install path, and entry role. Vector cache paths and offline setup live in [docs/ans-layout.md](docs/ans-layout.md).

## Requirements & Auth

- Node.js >= 22.19.0 (source builds pin pnpm 11.24.0 via `packageManager`)
- At least one reachable search provider (`ans recommend` only reads local domain files and needs no key):
  - `EXA_API_KEY` — Exa (domain pre-filter with a key; free quota works without one, post-filter only)
  - `TAVILY_API_KEY` — Tavily (supports domain pre-filter; free quota works by default)
  - `ANYSEARCH_API_KEY` — anysearch MCP (optional; free quota works, post-filter only)

Store a key once so CLI, MCP, and GUI hosts all share it:

```bash
ans auth set openai            # hidden input, saved once
ans auth list                  # stored providers and bound endpoints
ans auth remove openai         # delete one entry
ans auth repair                # keep readable keys, drop only the broken record
```

Keys are stored in **plain text** in `~/.ans/credentials.json` with owner-only OS permissions, and explicit environment variables (`ANS_LLM_API_KEY` or `*_API_KEY`) always win. See [docs/ans-layout.md](docs/ans-layout.md) for file layout, ACL checks, and broken-file handling.

## Domains, Abstain & Skills

A domain is a TOML file under `<project>/.ans/domains/` (or `ANS_DOMAINS_DIR`) declaring enabled providers and an authoritative `urlAllowlist`. Filtering runs in two steps: providers that support it pre-filter first, then the retrieval engine post-filters before merging results. If an explicitly requested `ANS_DOMAIN` is missing, invalid, or broken, `ans` stops with an error instead of falling back to unfiltered search.

When filtering leaves zero results and the gate or clean empty provider replies explain why, `ans` **abstains** as a normal outcome:

```text
abstain: no results came back for cold domain (pre-filtered 0, post-filtered 0, gate pre)
```

- Exit codes: `0` ok or abstain · `1` failure, or zero results that are not an abstain · `2` usage error · `3` no usable model config for `chat`, or `search` abstained under `--fail-on-abstain` · `4` refused because an upgrade paused new tasks (`ans upgrade cancel` reopens admission) · `5` `doctor --strict` found unchecked items with no failures.
- Automation should inspect `--json` (`outcome` and `abstain`) or MCP `structuredContent.abstain` (`isError` stays `false`).

Deeper references:
- Filtering rules, strict domain errors, and writing `ans recommend` descriptions: [docs/domains.md](docs/domains.md)
- Internal data injection via `[rag] adapter` (`none` / `note` / `fts`): [docs/rag-adapters.md](docs/rag-adapters.md)
- Vertical routing (`--vertical-domain`, independent from `urlAllowlist`): [docs/vertical-domains.md](docs/vertical-domains.md)
- Managing Agent Skills with `ans skill` (installing does not activate or wire a host): [docs/skills.md](docs/skills.md)
- Safe version upgrades (`ans upgrade status` / `wait` / `cancel` / `prune`): [docs/upgrade.md](docs/upgrade.md)

## MCP Server

```bash
ans-mcp                                         # stdio transport (default)
ans-mcp --transport http --port 3001            # Streamable HTTP (127.0.0.1 only)
```

Tools: `search_web`, `research_web`, `recall_memory`, `query_knowledge`, and `ans_chat`. Both `ans-mcp` and `ans mcp` resolve the active domain from `ANS_DOMAIN` first and then the saved `ans domain` choice in `~/.ans/config.env`. Tools never write to stdout.

For tool schemas, transports, protocol version handling, `ans_chat` sessions, and the [upstream provider transport matrix](docs/mcp-server.md#upstream-provider-transport-matrix), see [docs/mcp-server.md](docs/mcp-server.md) and [docs/chat-sessions.md](docs/chat-sessions.md).

## How It Works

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
| Antigravity CLI (`agy`) | 1.2.5 | named-hook map `hooks.json` (5 events via argv) | Live-tested (partial scope) · [doc](docs/antigravity-integration.md) |
| Antigravity IDE | 2.12.2 | `.antigravity/rules/anysearch.mdc` fallback | IDE does not run hooks (reproduced) · [doc](docs/antigravity-integration.md) |
| DeepSeek Harness (`dsh`) | 0.2.2-rc.1 | native registration (`ctx.tools`) + `dsh-plugin` Cordis bundle | Live-tested (web UI + live reload) · [doc](docs/deepseek-harness-integration.md) |

"Verified" means tested end-to-end on a real host with captured `stream-json` logs. WindSurf and Kiro are instruction-only hosts (`ans host connect` writes a read-only `SKILL.md` with no MCP or hooks) and are not live-tested yet.

## Known Limitations

- **`anysearch` cannot pre-filter by hostname**: its MCP `domain` parameter is a vertical-routing enum, so hostname filtering runs after results return. The adapter wires `search` and `extract` (used by internal page fetch); `get_sub_domains`, `batch_search`, and `score` are not wired.
- **`query_knowledge` returns empty by default**: all shipped domains default to `rag.adapter = "none"`. Enabling `fts` reads the store-wide shared research database rather than a single session.
- **MCP protocol negotiation**: `2026-07-28` clients negotiate down to `2025-11-25`, and stateless HTTP calls without per-request client identity record `mcp_unknown`.
- **macOS forced-exit `libc++abi` aborts**: a forced `process.exit()` while native objects remain alive can abort; automation should read `--json` or `structuredContent.abstain` instead of relying on exit codes alone.

Full list and history: [docs/limitations.md](docs/limitations.md).

## Why It's Designed This Way

- **Vertical domains in code**: `urlAllowlist` is enforced by the retrieval engine, not left to a prompt instruction.
- **Abstain over guessing**: when the domain gate leaves zero results, the CLI says so cleanly instead of inventing an answer.
- **Skip broken parts**: failing hooks, providers, or optional packages are skipped instead of crashing the host agent.

## Docs & Contributing

- Releases & changelog: [Releases](https://github.com/Xxx91n/anysearch-cli/releases) · [CHANGELOG.md](CHANGELOG.md)
- User docs: [domains](docs/domains.md) · [skills](docs/skills.md) · [upgrade](docs/upgrade.md) · [ans-layout](docs/ans-layout.md) · [chat-sessions](docs/chat-sessions.md) · [mcp-server](docs/mcp-server.md) · [rag-adapters](docs/rag-adapters.md) · [vertical-domains](docs/vertical-domains.md) · [limitations](docs/limitations.md)
- Repo conventions: [GLOSSARY.md](GLOSSARY.md) · [AGENTS.md](AGENTS.md) · `docs/agents/`
- Packages: `packages/kernel` · `packages/store` · `packages/retriever` · `packages/embedding` · `apps/cli` · `apps/mcp` · `apps/plugin` · `apps/dsh-plugin`

Build and run from source:

```bash
git clone https://github.com/Xxx91n/anysearch-cli && cd anysearch-cli
pnpm install --ignore-scripts --node-linker=hoisted   # prebuilt better-sqlite3, no node-gyp
pnpm build
node apps/cli/dist/index.js doctor
ANS_DOMAIN=docs node apps/cli/dist/index.js search "pnpm workspace"

# source MCP dev (rebuild after MCP or hook edits)
pnpm -C apps/cli build && pnpm -C apps/cli dev mcp --help
```

Run single-package tests with `node --import tsx --test` and full pre-release checks with `node scripts/ship-gate.mjs`.
