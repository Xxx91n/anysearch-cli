# Configuration and Data Layout (`.ans`)

AnySearch uses two directories: **`~/.ans` for user-level state** and **`<project>/.ans` for project-level state**. Every path is defined once in `packages/store/src/ans-paths.ts` (with two intentional leaf exceptions noted at the end). Earlier versions split state across `~/.anysearch` and `~/.anysearch-cli` (and the same pair inside projects); consolidating under `.ans` removes the guesswork.

## The Two Roots

| Scope | Directory | How it is resolved |
| --- | --- | --- |
| User | `~/.ans` | `USERPROFILE` (Windows) or `HOME`, falling back to `os.homedir()` |
| Project | `<project>/.ans` | Current working directory |

Environment variable names did not change — they all remain `ANS_*` (plus `ANYSEARCH_MODEL_CACHE` for the optional embedding model cache).

## Where Each File Lives

### User Root (`~/.ans/`)

| Path | Purpose |
| --- | --- |
| `anysearch.db` | Persistent SQLite database: sessions, messages, budget ledger, task/process registry, observations |
| `project-index.db` | Shared project index across all workspaces, keyed by `project_path` |
| `config.env` | Persisted active domain (`ANS_DOMAIN`) written by `ans domain` |
| `config.toml` | User-level `[llm]` and `[recall]` configuration |
| `credentials.json` | Plaintext, owner-only provider and model API keys managed by `ans auth` |
| `server-token` | Bearer token for this machine's local plugin server installation |
| `server.json` | Active listen address published by the local plugin server |
| `session` | Observation session anchor (not used to auto-resume `ans chat`) |
| `skills/` | User-scoped skills (`skills/synced/` managed by `ans skill`; sibling folders are user-authored) |
| `MEMORY.md` | User-level memory projection (regenerated on update) |
| `models/` | Local cache directory for the optional embedding model |
| `pi-sessions/` | Append-only conversation records (follows `~/.ans`; placed beside the DB only when `ANS_DB_PATH` is explicitly set) |
| `attribution-gold-revisions/` | Versioned root for attribution calibration snapshots |
| `host-wiring/` | Operation logs and pre-write backups for `ans host` |
| `.layout.json` | Migration record listing what moved from legacy roots, what stayed pending, and why |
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

Custom domain files previously lived at `<project>/domains/`. They now belong under `<project>/.ans/domains/` and move automatically on the next CLI run in that project. While the old folder is the only one present, AnySearch still reads it, and `ANS_DOMAINS_DIR` overrides both. The built-in `domains/` directory at the repository root is source data for bundled domains and is never moved.

## Optional Vector Search Model Cache (`~/.ans/models`)

`@anysearch-cli/embedding` is an optional peer dependency (`peer-optional`) and is never installed automatically. Without it, AnySearch runs FTS-only:

```bash
npm i -g @anysearch-cli/embedding
ans doctor                    # confirms the vector arm is present and active
ans memory backfill-vectors   # backfills vectors for existing rows; downloads the model on first run (~130 MB)
```

- On first use, the model downloads from `huggingface.co` and caches under `~/.ans/models`.
- Set `ANYSEARCH_MODEL_CACHE` to store or read the model cache from a different directory.
- **Offline machines**: copy an already populated cache directory from a connected machine into `~/.ans/models` (or your `ANYSEARCH_MODEL_CACHE` path).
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
  - On Windows, `~/.ans` receives one inheritable owner-only DACL (current user, `SYSTEM`, `Administrators`) so `anysearch.db` and its SQLite sidecars (`-wal`, `-shm`, `-journal`) inherit it. Permissions on the database and `server-token` are best-effort: a failure warns once and surfaces in `ans doctor`, but does not block commands.
- **Corrupted file handling (`[BROKEN]` and `ans auth repair`)**: if `~/.ans/credentials.json` is invalid JSON, has the wrong shape, or contains an unreadable record, `ans auth set` and `ans auth remove` refuse to overwrite it and name the file. `ans auth` marks every unreadable provider as `[BROKEN]` (instead of `not set`) and exits `1`. Run `ans auth repair` to keep the valid records and drop only the corrupted ones.

## Legacy Directory Migration

### User Scope: Automatic on First Run

CLI, MCP, and the plugin server run `ensureAnsLayout()` on startup:

1. Moves files from `~/.anysearch` and `~/.anysearch-cli` into `~/.ans` (rename on the same volume; copy-then-remove across volumes).
2. **Databases are copied, never renamed**: a running plugin server may hold the database open, and moving the main file out from under its `-wal` corrupts SQLite. AnySearch copies the database using SQLite's online backup (`VACUUM INTO`) and leaves the old file in place as a pre-migration backup.
3. **Conflicts keep the newer file**: if `~/.ans` already has a file with the same name, AnySearch keeps it, leaves the legacy file untouched, records it under `pending` in `.layout.json`, and prints the conflict to stderr.
4. Empty legacy directories are removed; non-empty ones stay.
5. Pending entries are retried on the next run and reported on every run until resolved.
6. **`.layout.json` is a log, not a one-time flag**: every startup still checks legacy roots, so if an older version of `ans` writes to `~/.anysearch` again, the next run migrates it too.

### Project Scope: On Demand Per Project

AnySearch does not scan your disk for projects. When you run `ans` inside a project, it moves `<project>/.anysearch` and `<project>/.anysearch-cli` into `<project>/.ans` (typically a straight rename; failures retry on the next run without writing a `.layout.json`).

**Exception — project-local databases are never moved**: `project-index.db` belongs in `~/.ans/project-index.db` (partitioned by `project_path`), not inside each project. Any leftover `<project>/.anysearch/project-index.db` is left alone; `ans` explains what it is so you can delete it or point `ANS_PROJECT_DB` at it.

### Read-Only Commands and Hooks

- **Hooks are read-only compatible**: hooks run on the host's hot tool-call path and never migrate directories. They check `.ans` first and fall back to legacy names until you run `ans` once in that project.
- **Read-only CLI commands skip migration**: `ans upgrade status` and `ans doctor` do not modify the layout before reporting on it; they use read-time fallback instead.
- **Reads always prefer `.ans`**: every path helper resolves "use `.ans` if present, else legacy path if present, else target `.ans` path." Writes use the same resolved path so a setting never splits across two files.
- **Conversation records follow `~/.ans`**: `pi-sessions/` lives under `~/.ans` rather than beside the database (unless `ANS_DB_PATH` is explicitly set), so history stays readable even if a database snapshot failed.

## Failure Handling and `.layout.json`

- **Cannot create `~/.ans`** (permissions, full disk): fails immediately and stops the command. Legacy directories stay intact; fix permissions and rerun.
- **Database snapshot fails**: logs the reason to stderr, keeps reading the legacy DB for this run, records the entry in `.layout.json`, and retries next run.
- **Single file cannot move** (locked or permission denied): logs each path and reason to stderr, keeps reading from the old location for this run, and retries next run.

Example `~/.ans/.layout.json`:

```json
{
  "version": 1,
  "migratedAt": "2026-11-20T00:00:00.000Z",
  "moved": [{ "from": ".../.anysearch/config.env", "to": ".../.ans/config.env", "how": "moved" }],
  "pending": [{ "path": ".../.anysearch/anysearch.db", "reason": "..." }]
}
```

`how` is one of `"moved"` (rename), `"copied"` (cross-volume copy), or `"snapshot"` (SQLite online backup).

## After Upgrading to `.ans`

1. Keep using `ans` normally. The first run migrates files silently when clean, or lists any pending items on stderr.
2. Verify your state is intact (`ans doctor`, `ans chat --list`, `ans skill list`).
3. Once satisfied, you can delete any leftover `~/.anysearch` or `~/.anysearch-cli` directories manually. **AnySearch never deletes legacy databases automatically** — keeping or deleting the pre-upgrade copy is your call.

## Scope Notes and Breaking Change

- **No disk-wide project scanning**: only the current working directory is migrated when you run `ans` there.
- **No automatic deletion of old data**: legacy databases, sessions, and ledgers stay untouched.
- **Two intentional exceptions outside `ans-paths.ts`**: `scripts/ans-home.mjs` (a plain-Node release script that mirrors the same two home-dir rules outside TypeScript) and `@anysearch-cli/embedding`'s default cache directory (a zero-dependency leaf package whose default is overridden via `setModelCacheDir` before loading).
- **Breaking change for external scripts**: any shell alias, CI job, or script that hard-coded `~/.anysearch`, `~/.anysearch-cli`, `.anysearch`, or `.anysearch-cli` must switch to `~/.ans` or `.ans`. Environment variables (`ANS_*`) do not need to change.
