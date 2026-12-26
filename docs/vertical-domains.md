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
upstream `get_sub_domains` tool (queried 2026-09-25, updated for `ip` on
2026-11-07, refreshed against live `get_sub_domains` on 2026-12-25; the
`finance.fundamental` validator live probe is from 2026-12-26,
`https://api.anysearch.com/mcp`). The client does not ship a copy of the
enum. The REST catalogue was not re-checked on 2026-12-25.

The client checks the shape only (non-empty strings / Record). A bad
`sub_domain` value, or a missing required `sub_domain_params`, comes back as
an upstream `isError`. When the upstream returns `isError`, the anysearch
provider fails with an error. It does not turn that into an empty result that
looks like a normal search.

These are the 17 top-level domain values (the enum on `search.domain`, live
`get_sub_domains` snapshot 2026-12-25):

`academic` `agriculture` `business` `code` `energy` `environment`
`film` `finance` `gaming` `general` `health` `ip` `legal` `resource`
`cybersecurity` `social_media` `travel`

The 2026-12-25 live snapshot has 17 top-level domains, 16 vertical domains
(17 minus `general`), 39 tags (37 vertical tags plus `general.general` and
  `general.realtime`), and 185 parameter definitions (the local `docs.md`
  snapshot from 2026-12-09 had 171). `code.qa` was added on 2026-12-16. Other
  vocabulary changes are recorded in
  `docs/research/anysearch-mcp-param-diff-2026-12-25.md`, section 4.8
  (vocabulary changes).

What the upstream did (live probe 2026-09-25):

- `sub_domain` values and their per-tag parameter tables come from
  `get_sub_domains(domain=<d>)`. See the dated snapshot updates below for the
  current parameters of `finance.calendar` and `finance.fundamental`.
- A `domain` value outside the enum is accepted without an error. It falls
  back to a general-style result set. Errors come from the `sub_domain` and
  the params, not from the domain value.
- `domain` alone, with no `sub_domain`, still returns results. The docs call
  `sub_domain` "required", but the server does not enforce it.

Vocabulary snapshot update (live `get_sub_domains` 2026-12-25):

- **`security` → `cybersecurity`**: the top-level domain is `cybersecurity`
  (the old `security` value is gone; the 2026-09-25 probe above saw the old
  name). `cybersecurity` has 4 tags and 6 parameter definitions; those are
  recorded in `docs/research/anysearch-mcp-param-diff-2026-12-25.md`, section
  4.4 (`cybersecurity` rename), and not repeated here.
- **`finance.calendar` (9 parameters)**: `type` (required; CN: earnings,
  dividends, ipos, economic, forecast, express, trade_cal,
  corporate_action; US: earnings, dividends, ipos, economic; HK: earnings,
  dividends, economic; HK ipos and all GLOBAL types are unsupported),
  `market` (required; uppercase CN/US/HK; GLOBAL unsupported), `symbol`
  (conditionally required only for earnings, dividends, ipos, forecast,
  express, corporate_action; CN six digits + .SH/.SZ/.BJ; HK four or five
  digits + .HK; US uppercase ticker with internal . or -; omit for economic
  and trade_cal), `exchange` (required only for CN trade_cal:
  SSE/SZSE/CFFEX/SHFE/CZCE/DCE/INE), `date_range` (required; two inclusive
  dates YYYY-MM-DD..YYYY-MM-DD; US event windows at most 90 days),
  `report_period` (required only for CN earnings/forecast/express;
  YYYY/YYYYQ1..Q4 or quarter-end YYYY-MM-DD), `event_type` (required only
  for CN corporate_action: repurchase/holder_trade/pledge/unlock), `event`
  (economic only; non-empty literal substring, case-insensitive; `*` and
  empty values are invalid), `currency` (economic only; uppercase ISO 4217
  three-letter code).
- **`finance.fundamental` (11 parameters)**: `type` (required; CN: income,
  balance, cashflow, metrics, holder, fund_holding; US: overview, income,
  balance, cashflow, metrics, ratios, dcf, ratings, estimates,
  fund_holding, regulatory_filing, insider_trading, institutional_ownership;
  HK: overview, income, balance, cashflow, metrics, ratios, dcf, ratings,
  estimates, fund_holding; CN overview is unsupported; HK
  regulatory_filing, insider_trading and institutional_ownership are
  unsupported), `market` (required; uppercase CN/US/HK; GLOBAL
  unsupported), `symbol` (conditionally required: required for every type
  except US insider_trading (individual) and US institutional_ownership
  (individual/latest or cik lookup), and also required when
  aggregation=summary; CN company/ETF six digits + .SH/.SZ/.BJ, CN funds may
  use .OF; HK four or five digits + .HK; US uppercase ticker with internal .
  or -; fund_holding takes a fund/ETF code; bare codes and company names are
  invalid; a well-formed code with no data returns an empty result),
  `report_period` (YYYY/YYYYQ1..Q4 for income, balance, cashflow, metrics,
  ratios and CN holder; income/balance/cashflow and CN holder may also use a
  report-end YYYY-MM-DD; ratios with report_basis=ttm must omit it; US/HK
  estimates take only an exact target-period YYYY-MM-DD and require
  report_basis; US insider_trading summary optional YYYY/YYYYQn; US
  institutional_ownership with symbol or cik optional YYYYQn; required with
  selection=report_end_date; omit for overview, dcf, ratings, fund_holding,
  regulatory_filing), `report_basis` (CN/US/HK income and cashflow:
  annual, single_quarter, cumulative, ttm; balance: annual,
  single_quarter; US/HK metrics and estimates: annual, single_quarter;
  US/HK ratios: annual default, single_quarter, ttm (omit report_period
  with ttm); CN metrics and CN holder must omit it; YYYYQn implies
  single_quarter unless explicitly cumulative/ttm for income/cashflow (never
  annual); YYYY or omitted period implies annual; explicit YYYY only allows
  annual;
  statement report_period=YYYY-MM-DD requires an explicit basis; estimates
  with an exact target date require a basis; ttm needs four consecutive
  quarters and balance cannot use ttm), `aggregation` (US/HK ratings:
  consensus default or individual; US insider_trading and
  institutional_ownership: individual default or summary (summary requires
  symbol and forbids cik/date_range); omit for other types), `selection`
  (income/balance/cashflow or CN holder: latest default or report_end_date;
  report_end_date requires report_period and an exact report-end match;
  omit for other types), `document_type` (required for US
  regulatory_filing: annual/10-K, quarterly/10-Q, 8-K; omission is invalid;
  amendments 10-K/A, 10-Q/A and other forms are unsupported; omit for other
  types), `date_range` (required for US regulatory_filing by filing date
  with report_period omitted; optional for US insider_trading (individual)
  and latest US institutional_ownership filings when neither symbol nor cik
  is supplied and aggregation!=summary; invalid for CN holder, other
  market/types, fiscal report-period selection and current fund_holding
  snapshots), `model` (US/HK dcf only: standard default, levered, custom;
  omit for other types), `cik` (US institutional_ownership with
  aggregation=individual only: 1-10 ASCII digits, zero-padded to 10, e.g.
  1067983; cannot be combined with aggregation=summary; omit for other
  types). `cn_code` is no longer present.
- **`finance.fundamental` 2026-12-26 live probe**: `{type:"overview",
  symbol:"MSFT"}` returned `isError: true` with
  `Missing required params for tag 'finance.fundamental': market.`;
  `{type:"overview", market:"US", symbol:"MSFT"}` returned 1 result
  (`MSFT profile`) without `cn_code`. The validator now matches the
  2026-12-25 vocabulary: `type` and `market` are required, `symbol` is
  conditionally required by type. Full record:
  `docs/research/finance-fundamental-validator-2026-12-26.md`, section 2
  (two `tools/call search` runs).
- **`general.realtime`**: direct general route with `domain="general"`,
  `sub_domain="general.realtime"` and no `sub_domain_params`. Use it only
  for breaking, live or recent-days-or-weeks general web queries, not for
  historical, evergreen or non-time-sensitive searches. `get_sub_domains`
  rejects `general`; the route is still subject to the client's
  `urlAllowlist` post-filter and abstain rules. Source (2026-12-25): live
  MCP `initialize` / `search` / `batch_search` descriptions and the
  official `/v1/sub-domains` tag table.
- **`ip.patent` (6 parameters)**: `type` (Patent search category:
  GlobalPatent; no required marker), `keyword` (optional; overrides the
  search query when supplied), `applicant` (optional; English/Latin-script
  applicant or assignee organization name; cannot be combined with ipc, cpc
  or date_start), `date_start` (optional; earliest publication date,
  inclusive, YYYY/YYYYMMDD/YYYY-MM-DD; not an application date; cannot be
  combined with applicant, ipc or cpc), `ipc` (optional; IPC classification
  such as H01M or H01M10/0525; cannot be combined with applicant, cpc or
  date_start), `cpc` (optional; CPC classification such as H01M10/0525;
  cannot be combined with applicant, ipc or date_start). The four filters
  (`applicant`, `date_start`, `ipc`, `cpc`) allow at most one of them.
  Description: "Search published patent bibliographic records by topic."
  The 2026-12-26 probe (`docs/eval/ip-patent-probe-2026-12-26.md`, section
  `Evidence table`) confirms the 6-parameter vocabulary, that `ip.global` now
  returns `isError`, and that a forbidden filter combination silently falls
  back to general web results.

What the upstream did — `ip` update (live probe 2026-11-07):

- `ip.global` is the only `ip` sub-domain. It gathers global patents and
  traces patent families through EPO DOCDB/INPADOC (100+ countries with legal
  status). Its parameters are `type` (e.g. `GlobalPatent`), `keyword`,
  `applicant`, `ipc` (IPC/CPC class, e.g. `H01L`), and `date_start`
  (`YYYYMMDD`). The full probe output is in
  `docs/eval/ip-corpus-probe-2026-11-07.md`, section `Raw vocabulary table`.
  This observation was measured
  on the old `ip.global` tag (5 parameters, no `cpc`); the current tag is
  `ip.patent` (6 parameters, see the 2026-12-25 update above).
- This table was taken when the eval corpus was built. It is not a runtime
  list. The client still checks the shape only. The `ip` names appear in the
  eval corpus and its `vdomain` slice tag, not in the shipped routing code.
- `ip` with no `sub_domain` returns general web results, the same silent
  fallback as every other domain. An unknown `ip` sub-domain returns
  `isError` (`Invalid tag: ip.<value>`). An unknown `type` *value* is accepted
  silently (no `isError`). These behavior observations were made on the old
  `ip.global` tag; do not read them as a 2026-12-25 test of `ip.patent`.
