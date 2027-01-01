# Domains, Filtering, and Abstain

A domain is a TOML file that controls which search providers run, which hostnames are allowed (`urlAllowlist`), which tools the internal agent may call, and which retrieval adapter (`[rag]`) is active. Instead of asking a model to stay on approved sites, the retrieval engine enforces the allowlist in code and abstains when no results survive.

## Where Domain Files Live

Every entry point (CLI and MCP) searches the same directory chain in order, and the first matching `<name>.toml` wins:

1. `ANS_DOMAINS_DIR` — an explicit directory of `<name>.toml` files, if set.
2. `<project>/.ans/domains/` — project-local domain files.
3. `~/.ans/domains/` — user-level domain files shared by every project.
4. Built-in domains shipped with AnySearch (`default`, `docs`, `research`). Inside a source checkout, the repository root `domains/` takes precedence over the built package copy so edits take effect immediately.

Repeated paths are collapsed, so running from the home directory lists `~/.ans/domains/` once. The shared MCP daemon (`ans-mcp --transport http --daemon`) runs in its neutral cwd `~/.ans/mcp-neutral`, whose chain has no project `.ans/domains/`: `ans domain` prints a stderr warning (exit code stays 0) for domains that exist only in the project directory. A shared daemon started without the same `ANS_DOMAINS_DIR` cannot see those domains and fails when pinned to one. Put domains used by the shared daemon in `ANS_DOMAINS_DIR` or `~/.ans/domains/`.

## Selecting and Switching Domains

Set a domain for one command or session with `ANS_DOMAIN`, or persist a choice with `ans domain`:

```bash
export ANS_DOMAIN=docs          # scope the current shell or process
ans domain docs                 # validate and save ANS_DOMAIN=docs in ~/.ans/config.env
ans domain                      # inspect the current domain and list available ones
```

Resolution rules (`resolveActiveDomain` in `packages/store/src/local-service.ts`):

- Process `ANS_DOMAIN` wins over `~/.ans/config.env`.
- An explicitly empty `ANS_DOMAIN=""` means "no domain selected" and does **not** fall back to `~/.ans/config.env`.
- `ans domain <name>` validates the name, inheritance chain, and TOML schema before writing anything. If validation fails, the previous selection stays untouched and the command exits nonzero.
- `ans-mcp` reads the same resolution chain at startup (process `ANS_DOMAIN` first, then `~/.ans/config.env`) and snapshots the domain for the lifetime of the server process. The thin stdio bridge (`ans-mcp --bridge`) re-resolves the active domain before each new connection or reconnect, and `ans mcp` never copies `ANS_DOMAIN` from `~/.ans/config.env` into the child environment, so a later `ans domain` switch lets new connections reach the new domain's shared daemon.
- `ans domain` warns on stderr about domains that exist only in `<project>/.ans/domains/` (the CLI can load them, but the shared daemon's neutral cwd cannot) and still exits 0.

## Strict Failure on Declared Domains (`DomainConstraintError`)

AnySearch distinguishes between "no domain was requested" and "a domain was requested but could not be loaded" (`resolveDomainConstraint` in `packages/kernel/src/domain-constraint.ts`):

- **Undeclared**: neither `ANS_DOMAIN` nor `~/.ans/config.env` names a domain. Search runs across all providers with no URL allowlist. (A broken `default.toml` on disk still stops the run rather than silently dropping a declared budget or config.)
- **Declared, but missing, invalid, or broken**: if you explicitly name a domain via `ANS_DOMAIN`, `~/.ans/config.env`, or a flag, and that domain file is missing (`missing`), has an illegal non-empty name (`invalid`, such as a path-shaped value with slashes or `..`), or fails TOML/schema validation (`broken`), AnySearch throws `DomainConstraintError` and **stops immediately**. It never silently falls back to unfiltered web search when a declared domain cannot be established. (An empty `ANS_DOMAIN=""` resolves as `undeclared`, while `ans domain ""` fails argument validation with exit code `2`.)

## Research Quotas (`[research]`)

An optional `[research]` section sets how much searching a chat turn may do — the same caps apply to `ans chat` and to the MCP `ans_chat` tool, since both drive the same agent loop. Both caps are optional integers; leaving one out keeps the built-in value, so an empty section runs exactly the defaults.

```toml
[research]
maxSearches = 8        # integer 1..50, default 12
maxNoNewStreak = 2     # integer 1..10, default 2
```

- `maxSearches` — how many searches one run may execute before further search calls are refused.
- `maxNoNewStreak` — how many consecutive search rounds that bring no new URLs are tolerated before the run is told to answer from what it has.

An undeclared section keeps the built-in 12 / 2 exactly, so `default` and `docs` run as before. A derived domain that declares `[research]` restates the whole policy: the section replaces the base's, it does not merge field by field — the same rule as `[compaction]` and `[budget]`.

Declaring `[research]` also switches on the research protocol in the model's system prompt, but only when the kernel's own `fetch` tool is registered and survives the domain filter. A search-only domain never gets the read-pages requirement, and a domain without `[research]` (`default`, `docs`) gets exactly the same system prompt bytes as before. Every number in the protocol text comes from the built-in demand table (`RESEARCH_QUOTA`), these caps and the fetch page limits (`maxPages` / `maxUrlsPerCall`); the protocol narrows the number of angles and searches to fit the caps, and derives the per-angle page allowance so the worst-case page demand never exceeds `maxPages`. The ledger line is #1000 / #1001.

Both the domain schema and `scripts/validate-domains.mjs` reject a misspelled key and an out-of-range value, naming the field and the allowed range (`research.maxSearches=51 must be an integer in 1..50`).

## Two-Step URL Filtering

When the active domain defines a non-empty effective `urlAllowlist`, filtering runs in two steps:

1. **Step 1 — provider pre-filter**: providers that support domain pre-filtering receive the allowlist directly (`tavily` via `include_domains` with `include_domains_mode: "restrict"`, and `exa` on its paid REST arm via `includeDomains` on `search()`). Providers that do not support allowlist pre-filtering (such as `anysearch` and the free-quota Exa MCP arm) run without it and wait for step 2; AnySearch never pretends a provider pre-filtered when it did not.
2. **Step 2 — engine post-filter (final authority)**: before merging results and attaching source tags, the retrieval engine drops any URL outside `urlAllowlist`. Deny rules (`urlDenylist`) take priority over allow rules. Each allowlist entry covers both the bare hostname and its subdomains.

Notes:

- A domain TOML with no `urlAllowlist` returns unfiltered results unless the dev-only `ANS_URL_ALLOWLIST` override is active.
- `ANS_URL_ALLOWLIST` (comma-separated hosts) appends to the allowlist only when `ANS_ALLOW_ENV_OVERRIDE` is `1` or `true` (`0`, `false`, or empty leaves it off; any other value fails closed to deny-by-default). `urlDenylist` has no environment override.
- Provider-generated answers (`--mode answer` on Exa or Tavily) bypass URL filtering and are marked unverified.
- Every domain-filtered search writes two audit events to the run trace: `retrieval.domain_filter.pre` and `retrieval.domain_filter.post`.

## Abstain Semantics and Output Shapes

When a search finishes with zero results, AnySearch only **abstains** when it can prove why: either the domain gate dropped results, or every queried provider succeeded and simply returned nothing.

```text
abstain: no results came back for cold domain (pre-filtered 0, post-filtered 0, gate pre)
```

Key rules:

- **Abstain is a normal outcome, not an error**: `ans search` exits `0` by default. Pass `--fail-on-abstain` when automation needs a non-zero exit code (`3`).
- **Provider failures are never disguised as an abstain**: if every provider failed, or some providers failed while the rest returned nothing, `ans search` exits `1` and names the failed arms instead of blaming the domain policy.
- **CLI `--json` shape**: every search report includes `outcome` (`"answer"`, `"abstain"`, `"empty"`, `"failed"`, or `"cancelled"`) and an explicit `abstain` key. When the search did not abstain, CLI JSON writes `"abstain": null`. When it did abstain, `abstain` holds:

  ```json
  {
    "abstain": true,
    "reason": "...",
    "domain": "docs",
    "preFiltered": 0,
    "postFiltered": 0,
    "gate": "pre"
  }
  ```

- **MCP shape**: `search_web` and `research_web` follow the same abstain wire contract, with `isError` kept `false` on abstain. The text payload includes `"abstain": null` when absent, while `structuredContent` omits the `abstain` key when absent and populates `structuredContent.abstain` when set.
- **Multi-round `research_web`**: the top-level `abstain` marker describes only the last readable round; earlier rounds may already have returned results.
- **Automation tip**: on platforms where an exit-time native teardown crash could mask the process exit code, check the structured `abstain` field in `--json` or MCP `structuredContent.abstain` rather than relying on the exit code alone (see [limitations.md](limitations.md)).

## CLI Exit Codes (`0` to `5`)

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded, or `ans search` abstained without `--fail-on-abstain`. |
| `1` | Generic failure, zero search results caused by provider errors (not an abstain), failed domain switch, or fatal declared-domain error (`DomainConstraintError`). |
| `2` | Usage error (unknown command or flag, missing value, invalid domain name syntax, or out-of-range `--deadline`). |
| `3` | `ans chat` has no usable LLM model configuration, **or** `ans search` abstained under `--fail-on-abstain`. |
| `4` | Refused because an upgrade paused new tasks (`ans upgrade cancel` reopens admission; see [upgrade.md](upgrade.md)). |
| `5` | `ans doctor --strict` found no failures, but at least one check remained `unchecked`. |

## Recommending Domains (`ans recommend`)

`ans recommend` ranks all valid discoverable domains for a free-text task using only local TOML metadata — no search provider key is needed:

```bash
ans recommend "check TypeScript tsconfig strict options"
ans recommend "check TypeScript tsconfig strict options" --json
```

How it works:

- Indexes **`name` + `description` only** with BM25 (FTS5). If the optional `@anysearch-cli/embedding` package is installed, vector recall joins the ranking; otherwise it degrades cleanly to FTS-only.
- Prints the top 3 candidates with a confidence score. High confidence suggests `ans domain <id>`; low confidence lists the candidates with a machine-readable explanation of why none crossed the threshold.
- Never switches the active domain on its own. Broken domain TOMLs on the search chain are skipped so one invalid file does not block recommendations for the rest.

### Writing Good Domain Descriptions

Because `ans recommend` only sees `name` and `description`, vague descriptions silently fail to match:

- State **what the domain covers** using concrete nouns a user would actually type: tools, specs, formats, and sites (for example, `MCP spec / TypeScript tsconfig / pnpm settings`), with minimal adjectives.
- Add **distinct trigger words** that separate this domain from neighboring ones.
- Avoid negative phrasing like "not for finance" — every word is indexed and BM25 cannot interpret negation.
- Keep `description` to one line of roughly 250 characters or fewer, and keep `name` short and direct.

## Related Docs

- [rag-adapters.md](rag-adapters.md) — configuring `[rag] adapter` (`none`, `note`, or `fts`) per domain.
- [vertical-domains.md](vertical-domains.md) — AnySearch's separate vertical-routing axis (`--vertical-domain` and `[sources] vertical`).
- [mcp-server.md](mcp-server.md) — MCP tool arguments, report envelopes, and environment variables.
- [ans-layout.md](ans-layout.md) — `.ans` directory layout.
- [limitations.md](limitations.md) — known limits across providers, filtering, and exit behavior.
