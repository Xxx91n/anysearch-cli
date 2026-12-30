# Configuration and Data Layout (`.ans`)

AnySearch uses two directories: **`~/.ans` for user-level state** and **`<project>/.ans` for project-level state**. Every path is defined once in `packages/store/src/ans-paths.ts` (with three intentional leaf exceptions noted at the end). Older layouts are no longer read; see [Scope Notes and Breaking Change](#scope-notes-and-breaking-change).

## The Two Roots

| Scope | Directory | How it is resolved |
| --- | --- | --- |
| User | `~/.ans` | `USERPROFILE` (Windows) or `HOME`, falling back to `os.homedir()` |
| Project | `<project>/.ans` | Current working directory |

Layout environment variables use the `ANS_*` prefix, including `ANS_MODEL_CACHE` for the optional embedding model cache.

## Where Each File Lives

### User Root (`~/.ans/`)

| Path | Purpose |
| --- | --- |
| `ans.db` | Persistent SQLite database: sessions, messages, budget ledger, task/process registry, observations |
| `project-index.db` | Shared project index across all workspaces, keyed by `project_path` |
| `config.env` | Persisted active domain (`ANS_DOMAIN`) written by `ans domain` |
| `config.toml` | User-level `[llm]` and `[recall]` configuration |
| `credentials.json` | Plaintext, owner-only provider and model API keys managed by `ans auth` |
| `server-token` | Bearer token for this machine's local plugin server installation (also the shared MCP daemon fallback token) |
| `server.json` | Active listen address published by the local plugin server |
| `mcp/<domain>.json` | Shared MCP daemon discovery record for one Active Domain (`ANS_MCP_SERVER_REGISTRY` overrides the file path for tests) |
| `mcp/<domain>.json.lock` | Per-domain singleton lock held while the shared MCP daemon runs; released on exit and replaced when its owner pid is proven dead |
| `mcp-neutral/` | Shared MCP daemon neutral working directory, created owner-only (`0700` / owner-only ACL) at daemon startup |
| `domains/` | User-level custom domain TOML files, searched after the project directory and before built-ins |
| `session` | Observation session anchor (not used to auto-resume `ans chat`) |
| `skills/` | User-scoped skills (`skills/synced/` managed by `ans skill`; sibling folders are user-authored) |
| `MEMORY.md` | User-level memory projection (regenerated on update) |
| `models/` | Local cache directory for the optional embedding model |
| `pi-sessions/` | Append-only conversation records (follows `~/.ans`; placed beside the DB only when `ANS_DB_PATH` is explicitly set) |
| `attribution-gold-revisions/` | Versioned root for attribution calibration snapshots |
| `host-wiring/` | Operation logs and pre-write backups for `ans host` |
| `.upgrade-pause.json` | Upgrade pause baseline written by `ans upgrade wait` (see [upgrade.md](upgrade.md)) |
| `.upgrade-history.json` | Last 20 upgrade switch records (from/to versions, timestamp, reconnect list) |
| `.install-migrations/` | Pre-uninstall snapshots saved before `ans upgrade install --apply` removes legacy packages |

### Project Root (`<project>/.ans/`)

| Path | Purpose |
| --- | --- |
| `config.toml` | Project-level `[llm]` config; also acts as a project-root marker alongside `.git` |
| `skills/` | Project-scoped skills (`--project`) |
| `policy.json` | Hook-side URL policy cache |
| `hitl.pending` | Queue of URLs blocked during unattended runs awaiting HITL review |
| `routing-card.json` | `{"mdc": false}` disables Antigravity's `.mdc` fallback write; other keys are ignored |
| `MEMORY.md` | Project-level memory projection |
| `pi-agent/` | Project-local temporary directory for PI |
| `host-wiring/` | Project-level `ans host` operation logs and backups |
| `domains/` | Custom project domain TOML files; `ans hitl review --allow-url` appends entries here |

Custom domain files belong under `<project>/.ans/domains/` or `~/.ans/domains/`, and `ANS_DOMAINS_DIR` overrides the chain head. The built-in `domains/` directory at the repository root is source data for bundled domains, not a user directory.

## Optional Vector Search Model Cache (`~/.ans/models`)

`@anysearch-cli/embedding` is an optional peer dependency (`peer-optional`) and is never installed automatically. Without it, AnySearch runs FTS-only:

```bash
npm i -g @anysearch-cli/embedding
ans doctor                    # confirms the vector arm is present and active
ans memory backfill-vectors   # backfills vectors for existing rows; downloads the model on first run (~130 MB)
```

- On first use, the model downloads from `huggingface.co` and caches under `~/.ans/models`.
- Set `ANS_MODEL_CACHE` to store or read the model cache from a different directory.
- **Offline machines**: copy an already populated cache directory from a connected machine into `~/.ans/models` (or your `ANS_MODEL_CACHE` path).
- **Uninstalling**: removing `@anysearch-cli/embedding` cleanly falls back to FTS-only without crashing, and `ans doctor` reports the vector arm as unconfigured (not failed).

## Credentials Boundary and Permissions (`~/.ans/credentials.json`)

Store provider and model keys once with `ans auth` so every entry point on your account — including GUI hosts that inherit no shell environment — can read them:

```bash
ans auth set openai            # hidden prompt; saves key to ~/.ans/credentials.json
ans auth list                  # shows stored keys and each provider/endpoint binding
ans auth remove openai         # removes that entry
ans auth repair                # keeps readable keys from a broken file and drops unreadable records
```

Security and reliability rules:

- **Plaintext on disk**: `~/.ans/credentials.json` is stored in **plain text** — not encrypted and not backed by an OS keychain — and the file says so explicitly.
- **Environment variables win**: an explicit `ANS_LLM_API_KEY` or provider `*_API_KEY` always overrides the stored file.
- **Provider and endpoint binding**: every key is bound to one provider, and a model key is also bound to the endpoint it was entered for. If you change the provider or endpoint, the old key is not sent; enter a new one.
- **OS-native permissions (strict for credentials, best-effort for DB/token)**:
  - Before `~/.ans/credentials.json` is left on disk, AnySearch sets and verifies native OS permissions: mode `0600` on POSIX, and a parsed owner-only Windows DACL on Windows (a POSIX mode is never accepted as a stand-in on Windows). If permissions cannot be enforced, the write fails instead of leaving a world-readable copy.
  - On Windows, `~/.ans` receives one inheritable owner-only DACL (current user, `SYSTEM`, `Administrators`) so `ans.db` and its SQLite sidecars (`-wal`, `-shm`, `-journal`) inherit it. Permissions on the database and `server-token` are best-effort: a failure warns once and surfaces in `ans doctor`, but does not block commands.
- **Corrupted file handling (`[BROKEN]` and `ans auth repair`)**: if `~/.ans/credentials.json` is invalid JSON, has the wrong shape, or contains an unreadable record, `ans auth set` and `ans auth remove` refuse to overwrite it and name the file. `ans auth` marks every unreadable provider as `[BROKEN]` (instead of `not set`) and exits `1`. Run `ans auth repair` to keep the valid records and drop only the corrupted ones.

## Scope Notes and Breaking Change

- **No legacy layout compatibility**: `~/.anysearch`, `~/.anysearch-cli`, `<project>/.anysearch`, `<project>/.anysearch-cli`, and `<project>/domains/` are no longer read, migrated, or deleted. Data left there is ignored; move it by hand if you still need it.
- **No automatic deletion of old data**: old directories, old database files, sessions, and ledgers stay where they are and are ignored.
- **Schema migration backups still apply**: opening a database with an old schema still writes a pre-migration backup (`<dbPath>.pre-migration.db` plus a JSON record) before migrating it, `ans doctor` still reports the store layout and migration diagnostics, and `ans upgrade prune` still snapshots before deleting. This covers schema migrations, not file-name migrations.
- **Renamed data files**: `~/.ans/ans.db` replaces `~/.ans/anysearch.db`, `ans-pending.jsonl` replaces `anysearch-pending.jsonl`, and `ans.mdc` replaces `anysearch.mdc`. Old files are not read, migrated, or deleted.
- **Renamed environment variable**: `ANS_MODEL_CACHE` replaces `ANYSEARCH_MODEL_CACHE` (no fallback). `ANYSEARCH_API_KEY` and `ANYSEARCH_ENDPOINT` are external provider variables and are unchanged.
- **`.layout.json`**: no longer written or read; delete any leftover by hand.
- **Three intentional exceptions outside `ans-paths.ts`**: `scripts/ans-home.mjs` (a plain-Node release script that mirrors the same two home-dir rules outside TypeScript), `scripts/collect-mcp-processes.ps1` (a read-only Windows measurement script that mirrors the same home-dir and `~/.ans` path rules outside TypeScript, plus the Phase 2a `~/.ans/mcp/<domain>.json` discovery path), and `@anysearch-cli/embedding`'s default cache directory (a zero-dependency leaf package whose default is overridden via `setModelCacheDir` before loading).
- **Breaking change for external scripts**: any shell alias, CI job, or script that hard-coded `~/.anysearch`, `~/.anysearch-cli`, `.anysearch`, `.anysearch-cli`, `anysearch.db`, `anysearch-pending.jsonl`, `anysearch.mdc`, or `ANYSEARCH_MODEL_CACHE` must switch to the new names. Other `ANS_*` variables are unchanged.
- **No disk-wide project scanning**: only the current working directory is used when you run `ans` there; AnySearch never scans your disk for projects.
