<!-- Source: ce90ad60:README.md lines 1-15, 36-40, 58-62, 268-274, 289-293 -->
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

`ans doctor --live` probes only the providers that hold a key. A provider with no key stays
`unconfigured` and is not probed: doctor does not verify the free-quota path. The reason is recorded
as a `Design:` note beside the probe skip in `runDoctor` (`doctor.ts`), and the probe contract itself
sits in `probes.ts` (`PROBES`).


- The model downloads from huggingface.co on first use and caches in `~/.ans/models`
(override the location with `ANYSEARCH_MODEL_CACHE`).
- On offline machines, you can copy an already populated cache directory from a connected machine. After uninstalling this package, the CLI falls back to FTS-only without crashing, and `ans doctor` reports that row as 未配置 (unconfigured, not a failure).

## Requirements

| The `anysearch` adapter only wires `search` | `get_sub_domains`, `batch_search`, `extract`, and the live-but-undocumented `score` are not wired. Upstream tool count is not pinned (official docs list four tools, while the live endpoint has also returned `score`). A successful `search` reply's `_meta.request_id` is only diagnostic data in run traces, recorded only when the caller supplies a span; failed replies record nothing. It never enters results and cannot be used as an idempotency key |
| Exit-time `libc++abi` aborts may mask the abstain exit code | Automation must read the structured abstain marker (`--json` / `structuredContent.abstain`) instead of relying on the exit code alone |
| `rag.adapter = "fts"` is not enabled on any shipped domain | All three shipped domains stay on `adapter = "none"`. To enable it for a domain, configure it explicitly (#130) |
| `query_knowledge` only retrieves when the active domain enables `rag.adapter = "fts"` | It reads the store-wide shared research database through the domain retrieval adapter registry (#155). `none` and `note` return explicit empty results. Shipped domains are all `none`, so default installations answer empty |
| Omitting `[rag]` is not the same as `adapter = "none"` | The `rag` section replaces the whole section when declared: derived domains inherit their base domain's adapter/note, and inheritance chains without any adapter fail validation |
| `rag.adapter = "fts"` reads the **store-wide shared** research database, not the current session | This is an intentional boundary (#130): the store is the unit of isolation; sessions and domains are sub-scopes under it. Shipped domains default to `none`, so `fts` injection must be enabled manually (`recall_memory` already reads this same store scope) |
| MCP protocol versions: `2026-07-28` clients negotiate down to `2025-11-25` | stdio and stateless Streamable HTTP `initialize` return `2025-11-25` to modern clients, and all five tools work normally; older clients get their own version echoed back. Hand-rolled paths only support the legacy version: under stdio or in-memory (or HTTP without the `MCP-Protocol-Version` header), `server/discover` with a modern `_meta` returns `-32601`, and `tools/list` falls back to the legacy five-tool list. On HTTP, non-initialize requests carrying `MCP-Protocol-Version: 2026-07-28` are rejected before dispatch by the transport layer (HTTP 400 / JSON-RPC `-32000`); use the negotiated `2025-11-25`. See [docs/mcp-server.md](docs/mcp-server.md) |

- `docs/rag-adapters.md`: domain retrieval adapter configs (`none` / `note` / `fts`), injected content, and size limits
- `docs/limitations.md`: complete record of known limitations
- `docs/upgrade.md`: 换版本的四步（`status` → `wait` → 装文件 → `finish`）、两个版本为什么分开报、旧的多包安装怎么换
- `docs/agents/`: conventions for domain docs and GitHub issue tracker
- Repository layout: `packages/kernel` (engine) · `packages/store` (FTS5 memory, run traces, URL policy) · `packages/retriever` (provider adapters + RRF) · `apps/cli` · `apps/mcp` · `apps/plugin` (host hooks)
