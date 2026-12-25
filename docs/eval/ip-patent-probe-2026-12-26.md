Evidence for **#1038** (parent spec **#1034** §4.1): live read-only `ip.patent` MCP probe. Entry family: `vert-i11xx` corpus vocabulary, constraints, search shape, and boundary behavior. Raw replies came from `https://api.anysearch.com/mcp` on 2026-12-26; full raw text is in [docs/eval/ip-patent-probe-2026-12-26.json](ip-patent-probe-2026-12-26.json).

## Trigger

#1034 §4.1 needs a fresh live probe before the 5 `ip` corpus entries (`vert-i1101..i1105`) move from the old `ip.global` (5 params) to the current `ip.patent` (6 params). The 2026-11-07 probe ([docs/eval/ip-corpus-probe-2026-11-07.md](ip-corpus-probe-2026-11-07.md)) is stale: it saw `ip.global`, no `cpc`, and `espacenet.com`/`patsnap.com` hosts. This card records what the endpoint actually returns now, including whether `applicant + date_start` and `keyword + date_start` still work.

## Method

- Date: 2026-12-26 (UTC+8).
- Endpoint: `https://api.anysearch.com/mcp` (Streamable HTTP MCP).
- Auth: keyed via `Authorization: Bearer <redacted>`; the key is never written into this card or the JSON snapshot. Protocol negotiated: `2025-11-25`.
- Read-only: only `initialize`, `notifications/initialized`, `get_sub_domains`, and `search` were called. Nothing in the runtime, docs, or `eval-golden.json` was changed by the probe.
- 6 MCP sessions, 40 `tools/call` requests total (a primary 21-call session plus 5 follow-up sessions; ids restart at 1 in each session). Every session started with:

  ```json
  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"ip-patent-probe","version":"1.0"}}}
  ```

  followed by `{"jsonrpc":"2.0","method":"notifications/initialized"}`. Each request body below is the exact JSON sent; `id` is per-session. The same payloads are stored under `requests` in [docs/eval/ip-patent-probe-2026-12-26.json](ip-patent-probe-2026-12-26.json), where each request and response entry carries a 0-based `session` index (0–5).

  ```jsonl
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domain":"ip"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domain":"general"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip"}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent"}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent"}}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery"}}}}
{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD"}}}}
{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","ipc":"H01M"}}}}
{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","cpc":"H01M10/0525"}}}}
{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2022-01-01"}}}}
{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"20220101"}}}}
{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2022"}}}}
{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD","date_start":"20220101"}}}}
{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD","keyword":"solid-state battery"}}}}
{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD","ipc":"H01M"}}}}
{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","ipc":"H01M","cpc":"H01M10/0525"}}}}
{"jsonrpc":"2.0","id":18,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","ipc":"H01M10/0525"}}}}
{"jsonrpc":"2.0","id":19,"method":"tools/call","params":{"name":"search","arguments":{"query":"quantum computing patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery"}}}}
{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"bogus_type"}}}}
{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.bogus_xyz","sub_domain_params":{"type":"GlobalPatent"}}}}
{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.global","sub_domain_params":{"type":"GlobalPatent"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2022-01-01"}}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solar cell"}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solar cell","date_start":"2022-01-01"}}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2025-01-23"}}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2025-01-24"}}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solar cell","date_start":"2025-01-23"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2025-01-23"}}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2025-01-24"}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2024-06-17"}}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2024-06-18"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2022-01-01"}}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","keyword":"solid-state battery","date_start":"2024-06-17"}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD","date_start":"20220101"}}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","applicant":"BYD","ipc":"H01M"}}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","ipc":"H01M","cpc":"H01M10/0525"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2025-09-11"}}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2025-09-12"}}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent","date_start":"2023-08-01"}}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"solid-state battery patents","domain":"ip","sub_domain":"ip.patent","sub_domain_params":{"type":"GlobalPatent"}}}}
  ```

## Raw vocabulary and boundary replies

`get_sub_domains(domain="ip")` reply, verbatim:

```text
## ip Domain Capabilities (1 available)

### ip.patent
Search published patent bibliographic records by topic.

**Parameters:**
- `type`: Patent search category: GlobalPatent.
- `keyword`: Optional structured keyword; overrides the search query when supplied.
- `applicant`: English/Latin-script applicant or assignee organization name. Optional; cannot be combined with ipc, cpc, or date_start.
- `date_start`: Earliest publication date (inclusive), YYYY, YYYYMMDD, or YYYY-MM-DD; not an application date. Optional; cannot be combined with applicant, ipc, or cpc.
- `ipc`: IPC classification such as H01M or H01M10/0525. Optional; cannot be combined with applicant, cpc, or date_start.
- `cpc`: CPC classification such as H01M10/0525. Optional; cannot be combined with applicant, ipc, or date_start.
```

`get_sub_domains(domain="general")` reply (`isError: true`), verbatim:

```text
Invalid domain "general": get_sub_domains is only for vertical domains. For general web search, call search directly without get_sub_domains.
```

`search` with `sub_domain="ip.bogus_xyz"` reply (`isError: true`), verbatim:

```text
Invalid tag: ip.bogus_xyz.
```

`search` with `sub_domain="ip.global"` reply (`isError: true`), verbatim:

```text
Invalid tag: ip.global.
```

Representative `search` reply (`type=GlobalPatent`), header plus the first result block, verbatim; the remaining 9 blocks and all other replies are in [docs/eval/ip-patent-probe-2026-12-26.json](ip-patent-probe-2026-12-26.json):

```text
## Search Results (10 results, 1563ms)

### 1. Catholytes for aqueous lithium/air battery cells
- **URL**: https://patents.google.com/patent/US8658304B2/en
- **Published**: 2014-02-25T00:00:00Z
- Title: Catholytes for aqueous lithium/air battery cells URL: https://patents.google.com/patent/US8658304B2/en Authority: US Assignee: Polyplus Battery Company Inventor: Steven J. Visco Publication: US8658304B2 Priority Date: 2008-06-16 Filing Date: 2012-10-29 Publication Date: 2014-02-25 Grant Date: 2014-02-25 Language: en PDF: https://patentimages.storage.googleapis.com/b3/bb/b0/87373d13a9a3ae/US8658304.pdf Figures: 13 Figure: https://patentimages.storage.googleapis.com/34/85/3c/d6dcadcb1caaa8/US08658304-20140225-D00000.png
```

## Evidence table

### Vocabulary

| Check | Observed |
|---|---|
| `get_sub_domains(domain="ip")` | `## ip Domain Capabilities (1 available)`; only `### ip.patent`; no `ip.global` |
| Parameters | 6: `type`, `keyword`, `applicant`, `date_start`, `ipc`, `cpc` |
| `type` marker | no `(required)` marker; description says `Patent search category: GlobalPatent.` |
| Mutex text | `applicant`, `date_start`, `ipc`, `cpc` each say "cannot be combined with" the other three (at most one of the four) |
| `get_sub_domains(domain="general")` | `isError: true`, text `Invalid domain "general": get_sub_domains is only for vertical domains. For general web search, call search directly without get_sub_domains.` |
| Old tag `ip.global` | `isError: true`, text `Invalid tag: ip.global.` |

### Constraints

| Case | `isError` | Results | Shape | Conclusion |
|---|---|---|---|---|
| `applicant + date_start` (`BYD` + `20220101`) | absent | 8 (repeat 7) | mixed general-web hosts (`carnewschina.com`, `electrive.com`, `autotechinsight.spglobal.com`, `autos.yahoo.com`, `reddit.com`, `patents.justia.com`, `fuelcellsworks.com`, `patents.google.com` ×1) | forbidden combo is **not** an error; silently falls back to general web search. Repeat gave the same fallback shape. `vert-i1105` must drop `date_start`. |
| `keyword + date_start` (`solid-state battery` + `2022-01-01`) | absent | 3 | `patents.google.com` ×3; paths `/patent/CN114629649B/en`, `/patent/WO2025019099A2/en`, `/patent/CN122617493A/en` | works, no error. All returned publication dates are >= `2022-01-01` (2022-09-13, 2025-01-23, 2026-08-21). |
| `keyword + date_start` (`20220101`) | absent | 3 | identical 3 URLs as ISO format | YYYYMMDD accepted |
| `keyword + date_start` (`2022`) | absent | 3 | identical 3 URLs as ISO format | YYYY accepted |
| `keyword + date_start` (`solid-state battery` + `2024-06-17` / `2024-06-18`) | absent | 9 (repeat 9) | mixed general-web hosts; `2024-06-18` included `patents.google.com/patent/US20170179545A1` (published 2017-06-22) | some `date_start` values silently fall back to general web; date filtering is not consistently applied upstream |
| `keyword + date_start` (`solar cell` + `2022-01-01`) | absent | 3 | `patents.google.com` ×3 (`WO2025019099A2`, `CN121215035A`, `CN117054555A`) | works with another keyword too |
| `keyword` overrides `query` | absent | 10 each | same keyword `solid-state battery` with `query="solid-state battery patents"` vs `query="quantum computing patents"` returned the same 10 URLs | `keyword` overrides `query` |
| `applicant + keyword` (`BYD` + `solid-state battery`) | absent | 10 | `patents.google.com` ×10 | allowed; usable for the migrated `vert-i1105` |
| `applicant + ipc` (`BYD` + `H01M`) | absent | 8 (repeat 8) | mixed general-web hosts (`patents.google.com` ×2 + news/reddit/justia/USPTO) | forbidden combo silently falls back to general web |
| `ipc + cpc` (`H01M` + `H01M10/0525`) | absent | 9 (repeat 7) | mixed general-web hosts (`patents.google.com` ×1 + web hosts) | forbidden combo silently falls back to general web |
| `date_start` semantics | — | — | vocabulary text says "Earliest publication date (inclusive), YYYY, YYYYMMDD, or YYYY-MM-DD; not an application date." Live patent-only replies all had publication dates >= `date_start`. `date_start=2025-01-23` gave 2 patents (pub 2025-10-02, 2025-09-11); `2025-01-24` gave 1 patent (pub 2025-10-30). `AU2019355900B2` (filing 2019-10-02, publication 2025-10-02) was returned under `date_start=2025-01-23`, so the filter follows publication date, not application/filing date. No reply returned a record exactly on the boundary, so "inclusive" was not directly hit; the `2024-06-18` fallback returned `US20170179545A1` (published 2017-06-22) and the `2025-09-12` fallback returned `US20100273062A1` (published 2010-10-28), both older than `date_start`. | formats accepted; publication-date filtering observed in patent-only replies; filing date is not the filter; "inclusive" rests on the vocabulary text only; upstream applies `date_start` inconsistently |
| `ipc` / `cpc` formats | absent | 10 each | `ipc=H01M` → 10 `patents.google.com` URLs; `ipc=H01M10/0525` → 10; `cpc=H01M10/0525` → 10 | `ipc` accepts subclass (`H01M`) and full (`H01M10/0525`) forms; `cpc` was tested with the full form (`H01M10/0525`) only |

### Search shapes

All rows use `query: "solid-state battery patents"`, `domain: "ip"`, `sub_domain: "ip.patent"` unless noted. Counts are the `## Search Results (N results, …)` header and the number of `- **URL**` lines.

| Case | `isError` | Results | URL lines | Hosts | Paths |
|---|---|---|---|---|---|
| domain-only `ip` (no `sub_domain`) | absent | 8 | 8 | `patents.google.com` ×2 + `knowmade.com`, `interestingengineering.com`, `perspireip.com`, `cicenergigune.com`, `reddit.com`, `eureka.patsnap.com` | mixed general web; silently falls back to general web search |
| `ip.patent`, no params | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type=GlobalPatent` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type+keyword` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type+applicant=BYD` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type+ipc=H01M` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type+cpc=H01M10/0525` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| `type+keyword+date_start=2022-01-01` | absent | 3 | 3 | `patents.google.com` ×3 | `/patent/<publication>/<lang>` |
| `type+ipc=H01M10/0525` | absent | 10 | 10 | `patents.google.com` ×10 | `/patent/<publication>/<lang>` |
| unknown `type=bogus_type` | absent | 9 | 9 | mixed general web (`knowmade.com`, `mdpi.com`, `reddit.com` ×2, `patents.google.com`, `youtube.com`, `wipo.int`, `electrive.com`, `eureka.patsnap.com`) | silently accepted; falls back to general web search |

- URL-less records: every successful reply had the same number of `### N.` blocks and `- **URL**` lines (10/10, 8/8, 3/3, 9/9); no URL-less pure-text record appeared in these samples, so the old `parseSearchMarkdown` drop-block shape was not reproduced.
- `hitHosts`: `patents.google.com` in every patent-only reply. Old hosts `espacenet.com` and `patsnap.com` did not appear in patent-only replies (`eureka.patsnap.com` appeared only in general-web fallbacks).
- `hitPaths`: `/patent/` is still the common prefix (actual paths are `/patent/<publication>/<lang>`, e.g. `/patent/US8658304B2/en`). Concrete per-URL paths for every shape are in the JSON snapshot.
- `type+applicant=BYD`: all 10 results were `patents.google.com` patent records, but only 2 of 10 parsed `Assignee` values were BYD (`Byd Co Ltd`, `Byd Company Limited`); the applicant filter looks loose.

## Scope

- This card is evidence for #1038 / #1034 §4.1 only. It does not update `eval-golden.json` (that is #1042), the runtime adapter, or the old 2026-11-07 card.
- The probe ran keyed and completed; there is no "no key / quota" blocker. The 5 `ip` corpus entries do not need to be marked pending or tombstoned on probe grounds; the probe supports migrating them to `ip.patent`, with `vert-i1105` dropping `date_start` because `applicant + date_start` is a forbidden combo that silently falls back to general web.
- Upstream quirks recorded as observations, not product changes: forbidden filter combinations and an unknown `type` value return no `isError` and silently fall back to general web results; some `date_start` values also fall back to general web results (including records older than `date_start`); `applicant=BYD` returned patent records whose parsed assignees were mostly not BYD (only 2 of 10 were BYD), so applicant filtering looks loose. Re-probe before treating any of these as stable upstream guarantees.
- Auth used a keyed request; anonymous behavior was not tested here. The probe did not check `batch_search`, `extract`, `score`, or `tools/list`.
