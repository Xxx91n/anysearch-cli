# Claude Code project MCP discovery — 2026-12-05

Evidence for **#796** (host wiring: which project-level file name Claude Code
actually reads). Entry family: `ans host connect claude` MCP registration. The
raw text came from four headless `claude -p` runs on this machine (A–C
before the change, D after); the `init` events are projected below and in
[claude-mcp-discovery-2026-12-05.json](claude-mcp-discovery-2026-12-05.json).

## Trigger

`ans host connect claude` wrote `<project>/mcp.json`, but the repo only ever
verified the explicit `--mcp-config mcp.json` form. Whether interactive Claude
Code auto-discovers that name was unverified. If the host reads `.mcp.json`
instead, connect reports success into a file the host never opens — the same
shape as #792 (`CODEX_HOME`).

## Method

- Date: 2026-12-05. Host: Claude Code 2.1.251 (Windows 11, `claude.exe`).
- Tree: runs A–C used the #796 base (bfbbd899), where
  `pnpm -C apps/cli dev host connect claude --project <tmp>/p1` wrote
  `<tmp>/p1/mcp.json` and `<tmp>/p1/.claude/settings.json`. Run D used this
  branch after the `relPath` change, with
  `pnpm -C apps/cli dev host connect claude --verify=config --project <tmp>/p2`,
  which wrote `<tmp>/p2/.mcp.json`. The global `ans` on this machine is 0.2.0
  and has no `host` command, so every connect went through `pnpm ... dev` from
  the source tree; nothing was built.
- The MCP registration body in every run was
  `{"mcpServers":{"anysearch":{"command":"ans-mcp","args":[],"env":{}}}}`.
- A–C connect output: `写后验证通过` for `mcp.json` and
  `.claude/settings.json`, then exit 1 on the session probe (`ans-hook-claude`
  needs `apps/cli/dist/build-info.json`, and nothing was built here). The file
  is written before that probe. Run D passed `--verify=config` to skip the
  build-dependent layer, so it exits 0.
- Three headless runs in `<tmp>/p1` (A–C), same prompt and flags:

  ```
  claude -p "list the tools you have that start with ans_" --output-format stream-json --verbose
  ```

  Run C adds `--mcp-config mcp.json`. The file was renamed between runs;
  nothing else changed. Run D is the same command in `<tmp>/p2`, no flags.
- The measurement is the first `{"type":"system","subtype":"init"}` line of each
  run: its `mcp_servers` and `tools` fields. `init` is emitted before the first
  model call; the runs themselves ended with `Not logged in · Please run
  /login`, so no model was called and no key was used.

## Raw init fields

The `mcp_servers` arrays and tool names below are copied verbatim from the
`init` line; the rest of that line (model, cwd, slash_commands, …) is omitted.

Run A — file named `mcp.json`, no flag:

```json
{"mcp_servers":[{"name":"plugin:context-mode:context-mode","status":"connected"}]}
```

`tools` has 33 entries and no `mcp__anysearch__*`; the only MCP tools are
`mcp__plugin_context-mode_context-mode__*`.

Run B — same file renamed to `.mcp.json`, no flag:

```json
{"mcp_servers":[{"name":"plugin:context-mode:context-mode","status":"connected"},{"name":"anysearch","status":"connected"}]}
```

```json
["mcp__anysearch__ans_chat","mcp__anysearch__query_knowledge","mcp__anysearch__recall_memory","mcp__anysearch__research_web","mcp__anysearch__search_web"]
```

Run C — file named `mcp.json`, explicit `--mcp-config mcp.json`:

```json
{"mcp_servers":[{"name":"plugin:context-mode:context-mode","status":"connected"},{"name":"anysearch","status":"connected"}]}
```

Same five `mcp__anysearch__*` tools.

Run D — this branch after the `relPath` change:
`pnpm -C apps/cli dev host connect claude --verify=config --project <tmp>/p2`
wrote `<tmp>/p2/.mcp.json`. The same headless command in that directory, no
flags, shows the same connected server and the same five tools.

## Evidence table

| Run | File on disk | Flag | `anysearch` in `init.mcp_servers` | `mcp__anysearch__*` tools |
|---|---|---|---|---|
| A | `mcp.json` | — | no | none |
| B | `.mcp.json` | — | connected | 5 |
| C | `mcp.json` | `--mcp-config mcp.json` | connected | 5 |
| D | `.mcp.json` (written by `ans host connect claude`) | — | connected | 5 |

## Scope

- Only answers "does the host load this file name". It says nothing about
  interactive project-MCP trust: the headless runs never prompted. The
  existing "confirm trust on first use" todo stays.
- The five tool names come from the installed `ans-mcp` (0.2.0) on this
  machine. The ticket asks whether the file is read, not what the server
  exposes; the product change is the `relPath` value plus the copy around it.
- Run D proves the wiring, not the host: it shows that what `connect` writes
  today is a file this host version loads on its own.
- Host behavior is version-specific. Re-run A–C after a Claude Code upgrade
  before trusting the file name again.
