# AGENTS.md — anysearch plugin

## Capabilities

These are the tools the anysearch plugin handles. All use the `ans_*` prefix. A host may add its own prefix, for example `mcp__anysearch__search_web`.

- `ans_search_web` — Search the web right now across several sources, drop duplicates and merge the ranked lists into one order.
- `ans_research_web` — Deep research: returns merged results, with the citations in its text output, and an evidence check.
- `ans_recall_memory` — Look through research results already kept in local memory, using FTS5 keyword search; when they already answer the question, skip the repeat search.
- `ans_query_knowledge` — Search the organization's own knowledge base through the active domain's retrieval adapter.
- `ans_chat` — Agent loop with retrieval augmentation: a conversation that can call several tools in a row; with operation="consolidate" it saves selected stored materials as long-term knowledge (name a session or memory ids; allowSingleEvidence lets one reliable material correct existing knowledge; there is no whole-archive mode).

## Fail-open behavior

If the anysearch server cannot be reached, every tool still works, just with fewer features. The server publishes its address (127.0.0.1:33333 by default, or a free port when that one is taken) and one shared token under `~/.ans/`; hooks read both instead of guessing a port or copying a token.

- search_web / research_web go straight to the search code, with no warm-up lookup and no summary step.
- recall_memory returns an empty list instead of crashing.
- query_knowledge passes straight through to the domain retrieval adapter (RagAdapterPort).
- ans_chat runs without memory injection.

A broken hook exits 0. The shared hook code is the same on every host, but URL policy enforcement is not. When a call carries a URL and the URL policy cannot be read, the shared hook returns `ask`. Claude Code, Codex, CodeBuddy and the dsh plugin give that decision to the host: the call waits for approval, and the call is denied when there is no approval channel. Antigravity always allows, so on that host the call can go ahead without approval (0055).

## Namespace conventions

- Tool names start with `ans_` and are matched by the regex `/(?:^|_|__)(?:search_web|research_web|recall_memory|query_knowledge|ans_chat)$/`
- Hook names start with the `anysearch-*` prefix (for example anysearch-preheat, anysearch-distill, anysearch-session-start).
- Config environment variables: `ANS_SERVER_URL`, `ANS_SERVER_TOKEN`, `ANS_SERVER_PORT`, `ANS_SERVER_REGISTRY`, `ANS_PROJECT_DB`.
- IPC uses HTTP on 127.0.0.1 with a Bearer token, and times out after 5 seconds.
- Project-scoped routes (`/policy`, `/recall`, `/index`, `/purge`) refuse a request that does not name a real project root (Git root or `.ans/config.toml`; a project that still has the pre-#323 `.anysearch/config.toml` counts too, because `ansProjectConfigPath` answers for both). The hook resolves that root before calling; an unknown project is reported, never replaced with another project's records.
