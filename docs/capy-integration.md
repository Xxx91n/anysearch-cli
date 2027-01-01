# Capy integration

Capy manages its MCP server definitions on the Capy server side
(**Settings -> MCP & plugins**) and pushes them to the desktop app through
`mcp_sync` per jam/thread. Because that configuration lives outside the local
repository, this repo never writes Capy configuration automatically and does
not provide `ans host connect capy`. Configure Capy in its settings UI using
the guidance below.

## 1. Install (fresh machine)

```bash
npm i -g @anysearch-cli/cli
ans doctor            # env/keys/providers self-check
ans domain docs       # optional: pin the Active Domain
```

Global install puts `ans`, `ans-mcp`, and `ans-plugin-server` on `PATH`. On
Windows, npm creates shims such as `ans.cmd` and `ans-mcp.cmd`.

## 2. Keys

Store provider and model keys once with `ans auth set <provider>` (saved to
`~/.ans/credentials.json`, owner-only) or export them as OS-level environment
variables (`EXA_API_KEY`, `TAVILY_API_KEY`, `ANYSEARCH_API_KEY`,
`ANS_LLM_PROVIDER`, `ANS_LLM_MODEL`, `ANS_LLM_API_KEY`, and optionally
`ANS_LLM_BASE_URL` / `ANS_LLM_API` / `ANS_LLM_CONTEXT_WINDOW`).

Do **not** paste secrets into Capy's MCP server settings: Capy does not expand
`$VAR` placeholders in MCP headers or environment fields, so anything entered
there would be stored as a literal value on the server side.

## 3. Recommended setup: thin stdio bridge + shared daemon

Capy spawns one STDIO process per active jam. AnySearch reduces per-jam
process count and private memory in two steps:

1. **Zero-config gain (existing `ans mcp` / `ans.cmd mcp`)**: the product
   launcher (`ans mcp`) routes straight to the MCP entry in the same Node
   process without loading the CLI bundle, spawning a second Node process, or
   writing an `entry=cli` row. An existing Capy entry with Command `ans` (or
   `ans.cmd`) and Arguments `mcp` automatically drops from two Node processes
   per jam to one without changing Capy settings.
2. **Recommended v1 layout (thin stdio bridge + shared daemon)**: keep
   **STDIO** transport in Capy **Settings -> MCP & plugins**, and point the
   entry at the thin stdio bridge:

| Field | Recommended value | Notes |
|---|---|---|
| Transport | `STDIO` | Keep STDIO placement; do not switch to public Streamable HTTP. |
| Command | `ans-mcp` (or `ans` / `ans.cmd` on Windows) | Direct `ans-mcp` works everywhere; `ans` / `ans.cmd` with `mcp --bridge` routes to the same entry in-process. |
| Arguments | `--bridge` (or `mcp --bridge` when Command is `ans` / `ans.cmd`) | Starts the thin JSON-RPC stdio bridge without loading the engine, SQLite, Express, MCP SDK, or pi-ai. |
| Working directory | Leave default (per-thread / jam cwd) | The bridge resolves the jam's project root from its cwd and sends `x-ans-project` to the shared daemon so `recall_memory` targets that project. |
| Environment | Empty (`{}`) | Inherit OS environment and `~/.ans/credentials.json`; do not put keys or `ANS_DOMAIN` here if you switch domains with `ans domain`. |
| Also listens on | Leave empty | See [4. Limits of "Also listens on" and shared child](#4-limits-of-also-listens-on-and-shared-child) below. |

How the bridge and shared daemon work together:

- One shared HTTP daemon (`ans-mcp --transport http --daemon`) serves all
  jams sharing the same Active Domain, bound to `127.0.0.1` only and
  discovered via `~/.ans/mcp/<domain>.json`.
- Each jam keeps only a thin stdio bridge (`ans-mcp --bridge`) that never
  opens SQLite and never registers a `process_records` row; only the shared
  daemon registers one `entry=mcp` row.
- The shared daemon runs in the neutral cwd `~/.ans/mcp-neutral`, so domains
  used with Capy should live under `~/.ans/domains/` or `ANS_DOMAINS_DIR`
  rather than only inside `<project>/.ans/domains/` (see
  [domains.md](domains.md) and [chat-sessions.md](chat-sessions.md)).
- The shared daemon exits cleanly after 30 minutes of inactivity by default
  (`ANS_MCP_IDLE_MS` overrides the window, `0` disables it). On the next tool
  call, the bridge re-reads discovery and spawns a fresh daemon on demand.
  In-flight calls that fail because the daemon died or idle-exited return an
  explicit JSON-RPC error and are never replayed automatically.
- **No OS service or autostart**: AnySearch does not install Windows
  services, scheduled tasks, or startup entries. On Windows, a daemon spawned
  from inside Capy's job object may terminate when Capy exits; the bridge
  re-spawns the daemon on the next tool call.

## 4. Limits of "Also listens on" and shared child

Capy's UI imposes constraints that keep v1 on the per-jam thin stdio bridge:

- **Streamable HTTP requires non-loopback `https://`**: Capy's Streamable
  HTTP form rejects `http://127.0.0.1:...` and directs loopback servers to
  STDIO with **Also listens on**. Exposing a local MCP daemon over public
  HTTPS or a tunnel is **not** required for v1 — it increases exposure,
  requires literal bearer tokens (because Capy does not expand `$VAR`), and
  cannot vary `x-ans-project` dynamically per jam.
- **"Also listens on" is not "connect to an existing daemon"**: in Capy's
  STDIO form, **Also listens on** tells Capy that the command it launches
  also serves MCP over HTTP on that loopback URL instead of stdio. Capy still
  spawns the command, sends no custom headers, and uses `auth: "none"`, so an
  authenticated shared daemon (`Authorization: Bearer`) cannot be attached
  directly through that field.
- **Token and header limits**: Capy does not expand `$VAR` in settings,
  command placement submits no auth headers, and the desktop app does not
  inject `x-ans-project` automatically. Running the thin bridge locally on
  stdio avoids all three limits because the bridge reads the local bearer
  token (`ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token`) and computes
  `x-ans-project` from the jam's working directory.
- **Shared child experiment status**: Capy only shares a launched child
  across jams under strict conditions (a fixed port URL without `{port}`, an
  explicit fixed `cwd`, and identical launch/bundle/resolved digests),
  Windows port-ownership checks are weak, and `mcp_call` does not respawn a
  dead shared child automatically. A controlled two-jam experiment (fixed
  port `http://127.0.0.1:3011/mcp`, explicit fixed `cwd`) is deferred to
  manual multi-jam acceptance and is **not yet verified**. Keep the per-jam
  thin stdio bridge + shared daemon layout unless a future controlled test
  proves shared child reliable.

## 5. Resident plugin server (`ans-plugin-server`)

The resident plugin server (`ans-plugin-server`) stays separate from the
shared MCP daemon and is started manually by the operator when needed:

```bash
ans-plugin-server     # 127.0.0.1:33333 by default, Bearer token auto-generated
```

If `ans-plugin-server` is not running, `search_web`, `research_web`,
`query_knowledge`, and `ans_chat` are unaffected, and `recall_memory` still
returns internal archive hits while reporting `projectIndex: []` with
`projectIndexNote` prefixed `project index unavailable: ` (see
[limitations.md](limitations.md)).

## 6. Protocol compatibility and verification

Capy probes `server/discover` (`2026-07-28`) first and falls back to legacy
`initialize`. `ans-mcp` returns JSON-RPC `-32601` for `server/discover` and
negotiates `initialize` to `2025-11-25`, which the bridge forwards cleanly.

Check live status and measure multi-jam process/memory usage on Windows:

```bash
ans mcp status        # read-only discovery, daemon /health, process/task rows, upgrade gate
```

For formal multi-jam Windows process and private-memory snapshots (three
samples, median), use the read-only measurement script documented in
[eval/mcp-process-measurement.md](eval/mcp-process-measurement.md)
(`scripts/collect-mcp-processes.ps1`). Full daemon, bridge, auth, and trust
boundary details live in [mcp-server.md](mcp-server.md).
