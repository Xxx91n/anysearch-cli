# Upgrading: Four Inspectable Steps

Upgrading AnySearch is **not** a black-box self-updater. It is four separate steps, and you can inspect the state at every step — who is still running, whether files actually changed, which version is on disk, and which long-lived entries still need a reconnect:

```text
ans upgrade status  ->  ans upgrade wait  ->  install the new package  ->  ans upgrade finish
  check readiness         pause new tasks       npm / pnpm / registry        verify version, reopen admission
```

## Why Four Steps

AnySearch is an npm package, so replacing files belongs to your package manager (`npm i -g`), not to the CLI itself. A self-updating CLI pretends to be something it is not:

- If a self-update fails halfway through, half-replaced files cannot reliably roll themselves back.
- Editing npm's global directory directly breaks npm's own bookkeeping (`npm ls -g`).
- Replacing files on disk never hot-replaces running processes — npm does not notify them, so promising a transparent hot swap would be false.

Instead, you and your package manager handle file replacement, while `ans upgrade` handles the bookends: **confirming nobody is mid-task before you swap files, and verifying the new version is actually on disk afterward**.

## Step 1: `ans upgrade status`

Read-only check of whether it is safe to start an upgrade. It reports three things:

1. **Admission state**: open (new tasks are accepted) or closed (a pause from an earlier `wait` is still active).
2. **In-flight tasks**: every open row in `task_records`, stating whether this host can confirm the owning process is still alive (`alive`, `process gone while row stayed open`, or `different host, cannot confirm`). Open `process_records` rows alone do **not** block an upgrade — a long-lived MCP server stays alive continuously, so treating its PID as an unfinished task would make `wait` hang forever. Note that an `alive` status only confirms the PID is currently in use on this host; the OS can recycle PIDs after a crash, so check `startedAt` when a row looks unusually old.
3. **Installed vs. running versions**: which build is on disk and which entries are still running an older build (see [Why Two Versions Are Reported Separately](#why-two-versions-are-reported-separately)).

`status` also displays the most recent switch record (timestamp, previous/new version, and how many entries needed reconnection) so you do not have to open `~/.ans/.upgrade-history.json` manually.

Exit codes: `0` = ready to start; `1` = not ready yet (admission is closed, or open tasks remain).

## Step 2: `ans upgrade wait`

Closes admission for new work and waits for accepted tasks to finish:

```bash
ans upgrade wait --timeout 120000
```

- While admission is closed, new paid/work requests are refused immediately — the CLI exits **`4`** and MCP tools return `errorKind: "upgrade-in-progress"` — and they are **never queued or replayed**. Just rerun them after the upgrade.
- Status, diagnostics (`ans doctor`), the `ans upgrade` subcommands themselves, and the tail work of already-accepted requests (indexing, audit, summaries, settlement) keep running so nothing loses data.
- Once every open task drains, `wait` writes a **pause record** (`~/.ans/.upgrade-pause.json`) recording the version currently on disk and prints that it is safe to install new files. It **keeps admission closed**; `finish` reopens admission so there is no unguarded window between "ready to swap" and "swap finished".
- If tasks do not drain before `--timeout` (default `120000` ms), `wait` exits `1`, names every remaining blocker, and changes no files. It never reports the program as updated. Note that the 120 s default is shorter than a worst-case `ans_chat` call (300 s client turn budget plus up to 90 s for background summary drain, roughly 390 s); when a long `ans_chat` turn is in flight, pass a larger `--timeout` (for example `--timeout 420000`).

### Handling Stuck Tasks or Aborting a Pause

A dead PID or stale heartbeat is not proof that a task completed cleanly. Any open row whose owner this host cannot confirm stays a blocker until a human acts:

- **Acknowledge an unfinishable task**:

  ```bash
  ans upgrade dismiss <taskId> --reason "host crashed before closing task"
  ```

  Records why that row can never complete so it stops blocking admission (`--reason` is required).
- **Abort the pause and reopen admission**:

  ```bash
  ans upgrade cancel
  ```

  Reopens admission without killing any running work.

## Step 3: Install the New Package

`ans upgrade` never downloads, installs, or restarts processes for you. Replace the files with whichever tool manages your installation:

```bash
npm i -g @anysearch-cli/cli@latest
```

If you are moving off an older pre-0.2.0 multi-package global install, see [Migrating from the Legacy Multi-Package Layout](#migrating-from-the-legacy-multi-package-layout) (`ans upgrade install`).

> The sole exception to "never touches global packages" is `ans upgrade install`, which uninstalls legacy standalone global packages (the old packages being replaced, never the current package's own files) only after previewing and writing a recovery record.

## Step 4: `ans upgrade finish`

Run this after installing the new package:

1. Compares the current on-disk version against the pause record. **If they match, `finish` refuses**: the install step did not replace the files, so claiming the upgrade succeeded would be false. Admission stays closed.
2. When the version changed, `finish` appends a **switch record** to `~/.ans/.upgrade-history.json` (keeping the last 20 entries): from-version, to-version, timestamp, which entries are still running the old version (`pendingReconnect`), and which entries did not record their version (`unknownReconnect`). Those last two categories stay separate so "unknown" is never misreported as "old". Both lists are **point-in-time snapshots** recorded when `finish` runs and are not updated later: an HTTP MCP daemon listed in `pendingReconnect` may exit on its own once idle (see [Why Two Versions Are Reported Separately](#why-two-versions-are-reported-separately)), while the saved switch record keeps the snapshot from `finish`.
3. Reopens admission and removes the pause record.
4. Lists entries that still need a restart or reconnect, and prints the path to any pre-upgrade database backup (**report only** — restoring an older snapshot would discard post-upgrade writes, so no command does it automatically).

If no pause record exists, `finish` refuses instead of guessing what version you upgraded from.

## Pruning Old Task and Process History (`ans upgrade prune`)

Both `task_records` and `process_records` grow with every CLI command, hook write, and service start. `ans upgrade prune` keeps both tables bounded on demand (pruning never runs automatically):

```bash
ans upgrade prune --dry-run        # report how many rows would be removed per table
ans upgrade prune                  # snapshot first, then delete rows older than 30 days
ans upgrade prune --days 14        # override the default 30-day retention window
```

Deletion rules:

- **Open `task_records` rows are never deleted** (they are the upgrade blocking criterion).
- **Finished rows older than the retention window** (default `30` days) are deleted from both `task_records` and `process_records`.
- **Open `process_records` rows** are deleted only when this host can prove the PID is gone **and** the row is older than the retention window. A row whose PID is still in use stays untouched, because the OS may have reused that PID.
- **Snapshot before delete**: before deleting anything, `prune` snapshots the database and prints the snapshot path. If there is nothing to delete, no snapshot is created.

## Why Two Versions Are Reported Separately

Mixing up disk state and process state is the easiest way to misread an upgrade:

- **On-disk version**: read from `<package-root>/dist/build-info.json` — the code the **next** process launch will run.
- **Running version**: stamped once into the `build` column of `process_records` when a process starts, and never mutated afterward.

A long-lived MCP server can stay up across an entire upgrade: disk already has `0.3.0`, while that process is still executing `0.2.0`. Reporting only the disk version would falsely claim the running server is already upgraded.

`ans upgrade status` reports both and groups entries into three clear states:

| State | Meaning |
| --- | --- |
| Running older build | Recorded build differs from disk; restart or reconnect the host to pick up the new code. |
| Version not recorded | Older release did not stamp this column; calling it old or new would be a guess, so it is listed separately. |
| Running current build | Already on the on-disk build; no action needed. |

When the on-disk copy has no `dist/build-info.json` (for example, running straight from source), there is no baseline to compare against: every entry reports as indeterminate, and `finish` refuses to write a fabricated switch record.

Upgrades take effect via **restart or reconnect**, not transparent hot swap. AnySearch never restarts or force-kills processes behind your back; you choose when to restart each host.

HTTP MCP servers (both `--daemon` and standalone `--transport http`) still respect idle exit and build changes safely:

- While upgrade admission is closed or `~/.ans/.upgrade-pause.json` exists, an HTTP MCP server does **not** idle-exit; new tool calls are refused with `upgrade-in-progress` (never queued or replayed), while already-accepted work finishes on the running build.
- After `ans upgrade finish` reopens admission and removes the pause record, an idle HTTP MCP server with idle exit enabled (`ANS_MCP_IDLE_MS > 0`, default 30 minutes; `0` disables the timer completely) checks on-disk `build-info.json` when its idle timer fires: if it sees a new valid `buildId` different from its own, it waits one additional idle cycle and exits only after reading the same new `buildId` twice in a row (avoiding half-installed windows); when `build-info.json` is missing, corrupt, or still the same build, it exits on the normal idle window. Busy calls finish on the old build first.
- When using the thin stdio bridge (`ans-mcp --bridge`), the bridge keeps forwarding to a healthy old daemon until it exits, then spawns the new on-disk build automatically on the next request. A `pendingReconnect` entry in `~/.ans/.upgrade-history.json` remains a snapshot from `finish` time even after that old daemon exits on its own.

## Migrating from the Legacy Multi-Package Layout

Before 0.2.0, users installed three separate global packages (`@anysearch-cli/cli`, `@anysearch-cli/mcp`, `@anysearch-cli/plugin`) that wrote overlapping commands (`ans-mcp`, `ans-plugin-server`, and `ans-hook-*`) into the same global `bin` directory. Whichever package installed last won, so the installed version and the actual command target could drift out of sync.

```bash
ans upgrade install              # preview only: installed packages, bin targets, and plan
ans upgrade install --apply      # execute the plan: uninstall the legacy standalone packages
```

`ans upgrade install` classifies the global prefix into four verdicts:

| Verdict | Meaning | Safe to apply? |
| --- | --- | --- |
| `clean` | Only the single complete package is present and every bin points to it. | Nothing to do. |
| `legacy` | Legacy standalone packages remain, or bins still point to them. | Yes — removes legacy packages per plan. |
| `blocked` | A command target cannot be identified, or ownership between packages is ambiguous. | **No** — refuses to remove any package. |
| `absent` | Not installed in this prefix. | Does not install for you. |

Safety guarantees:

- **Unrecognized targets are never touched**: if a bin points to something AnySearch does not recognize (your own wrapper script or another tool named `ans`), `install` reports it and touches zero files.
- **Recovery record before deletion**: before uninstalling anything, `install --apply` saves the full snapshot (installed packages, bin targets, verdict, and plan) to `~/.ans/.install-migrations/<timestamp>.json`. If that file cannot be written, nothing is uninstalled.

### When `ans upgrade install` Cannot Run Yet

If an older package's `ans` still owns the global bin name, or a half-finished install broke the shim, invoke the standalone migration entrypoint directly by file path:

```sh
node "$(npm root -g)/@anysearch-cli/cli/dist/migrate-install.js"
```

```powershell
node "$(npm root -g)\@anysearch-cli\cli\dist\migrate-install.js"
```

It runs the exact same code and accepts the same options (including `--apply` and `--prefix <dir>`), using only built-in Node modules so it works even when global shims are broken.

## Common Options and Exit Codes

Shared flags on `ans upgrade`:

- `--timeout <ms>`: maximum wait time for `wait` (default `120000`).
- `--days <n>`: retention window for `prune` (default `30`).
- `--dry-run`: preview row counts for `prune` without deleting or snapshotting.
- `--reason <text>`: required explanation for `dismiss <taskId>`.
- `--prefix <dir>`: npm global prefix override for `install` (defaults to asking `npm`).
- `--apply`: execute the removal plan for `install`.
- `--json`: machine-readable output.
- `--db <path>`: persistent store path override (defaults to `ANS_DB_PATH`, then `~/.ans/ans.db`).

Exit codes: `0` ready / drained / switch verified / admission open; `1` open tasks remain, admission closed, disk version unchanged, or unrecognized bin target (`blocked`); `2` usage error.

## Troubleshooting

| Symptom | What happened | What to do |
| --- | --- | --- |
| `finish` says files did not change | Package install step did not update disk files | Run your package install again, then rerun `finish`; or run `ans upgrade cancel` to abort |
| `finish` says there is no pause record | `wait` was not run, or `~/.ans/.upgrade-pause.json` was removed | Run `ans upgrade wait` and repeat, or run `ans upgrade cancel` to reopen admission |
| `status` shows admission closed with no upgrade running | An earlier `wait` was interrupted (for example, Ctrl-C) | Run `ans upgrade cancel` to reopen admission |
| `install` reports `blocked` | One or more global bin targets could not be identified | Inspect who owns that bin first; only remove it if you confirm it belongs to AnySearch |
| Upgraded on disk, but a host still runs old code | npm never notifies already-running processes | Restart or reconnect that host |

## Boundaries and Non-Goals

- **No auto-updates**: no background version checks and no silent self-installation.
- **No force-killing tasks**: `wait` reports blockers instead of terminating processes.
- **No transparent hot swap**: whether a host automatically restarts its MCP server depends on that host's verified behavior.
- **No automatic snapshot rollback**: restoring an older database snapshot risks losing newer data and is always a manual decision.
- **Manual `node_modules` edits are outside the protocol**: replacing files directly without going through `wait` and `finish` carries no managed-upgrade guarantees.
- **Host config command paths are managed by `ans host`**: `finish` reminds you to check hosts, while `ans host status` and `ans host repair` handle host wiring.
- **Packaged migration acceptance runs in CI**: `scripts/installed-acceptance.mjs` exercises the packaged `dist/migrate-install.js` leg in remote CI; local unit tests cover migration classification, switch verification, and task/process registration. Non-Windows npm prefix layouts and real legacy 0.1.2 multi-package installs are validated through fixture-based tests rather than live legacy npm packages.
