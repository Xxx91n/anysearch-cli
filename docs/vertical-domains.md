# AnySearch Vertical Domains

AnySearch supports a separate **vertical routing** axis that can be passed per query or configured as a domain default. Vertical routing is completely independent of hostname allowlists (`urlAllowlist`).

## CLI Flags, MCP Arguments, and TOML Defaults

- **CLI flags**: `--vertical-domain <domain>`, `--vertical-sub-domain <sub_domain>`, and `--vertical-params '{"k":"v"}'`. Passing `--vertical-sub-domain` or `--vertical-params` requires `--vertical-domain`; malformed flags or non-object JSON fail fast with exit code `2`.
- **MCP arguments**: `verticalDomain`, `verticalSubDomain`, and `verticalParams` on `search_web` and `research_web`.
- **Whole-replace override**: passing query-level vertical arguments replaces the domain TOML's `[sources] vertical` default completely without deep merging.
- **Domain TOML default**:

  ```toml
  [sources]
  enabled = ["tavily", "exa", "anysearch"]
  vertical = { domain = "finance" }
  ```

  `sub_domain` is optional in the TOML default, but parameterized tags such as `finance.calendar` require `sub_domain_params` (`--vertical-params`) at query time or the upstream rejects the call.

## Provider Capability Check, Degradation, and Audit

- **Provider routing**: only providers declaring `verticalDomainSupported` (currently only `anysearch`) receive `domain`, `sub_domain`, and `sub_domain_params`.
- **Graceful degradation**: other providers ignore vertical parameters, run a normal query, and appear under `anysearch.vertical.degraded` in the audit event. Dropping a vertical hint on non-supporting providers never triggers an abstain.
- **Audit and result metadata**: every vertical search writes one `retrieval.vertical.pre` audit event recording parameter **key names only** (never values). Matching results carry `extra.vertical` for machine consumers.

## What the Upstream Accepts

This section is a snapshot taken on a given date. The live authority is the
upstream `get_sub_domains` tool (queried 2026-09-25 and updated for `ip` on
2026-11-07, `https://api.anysearch.com/mcp`). The client does not ship a copy
of the enum.

The client checks the shape only (non-empty strings / Record). A bad
`sub_domain` value, or a missing required `sub_domain_params`, comes back as
an upstream `isError`. When the upstream returns `isError`, the anysearch
provider fails with an error. It does not turn that into an empty result that
looks like a normal search.

These are the 17 top-level domain values (the enum on `search.domain`):

`academic` `agriculture` `business` `code` `energy` `environment`
`film` `finance` `gaming` `general` `health` `ip` `legal` `resource`
`security` `social_media` `travel`

What the upstream did (live probe 2026-09-25):

- `sub_domain` values such as `finance.calendar` / `finance.fundamental` come
  from `get_sub_domains(domain=<d>)`, together with a parameter table for each
  tag. For example, `finance.calendar` requires `type` ∈
  earnings|dividends|ipos|economic; `finance.fundamental` requires `type` plus
  `symbol` or `cn_code`, depending on the type.
- A `domain` value outside the enum is accepted without an error. It falls
  back to a general-style result set. Errors come from the `sub_domain` and
  the params, not from the domain value.
- `domain` alone, with no `sub_domain`, still returns results. The docs call
  `sub_domain` "required", but the server does not enforce it.

What the upstream did — `ip` update (live probe 2026-11-07):

- `ip.global` is the only `ip` sub-domain. It gathers global patents and
  traces patent families through EPO DOCDB/INPADOC (100+ countries with legal
  status). Its parameters are `type` (e.g. `GlobalPatent`), `keyword`,
  `applicant`, `ipc` (IPC/CPC class, e.g. `H01L`), and `date_start`
  (`YYYYMMDD`). The full probe output is in
  `docs/eval/ip-corpus-probe-2026-11-07.md`.
- This table was taken when the eval corpus was built. It is not a runtime
  list. The client still checks the shape only. The `ip` names appear in the
  eval corpus and its `vdomain` slice tag, not in the shipped routing code.
- `ip` with no `sub_domain` returns general web results, the same silent
  fallback as every other domain. An unknown `ip` sub-domain returns
  `isError` (`Invalid tag: ip.<value>`). An unknown `type` *value* is accepted
  silently (no `isError`).
