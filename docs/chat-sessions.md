# Chat Sessions: Starting, Resuming, and Contention

Each bare `ans chat "<question>"` starts a fresh conversation and prints `[session] <ID>`.

```bash
ans chat "how does RRF merge scores?"               # start a new session
ans chat --continue "show the formula"              # resume the most recent session in this project
ans chat --session <ID> "follow up on that"         # resume a specific session from any directory
ans chat --list                                     # list sessions for the current project
ans chat --list --unassigned                        # list legacy sessions and sessions with no project root
```

Key behavior:

- Explicit resume (`--continue` or `--session <ID>`) restores full conversation history and memory. If a session handle starts with a hyphen, pass `--session=<ID>`.
- `ANS_SESSION_ID` and `~/.ans/session` are used only for observation traces; they **never** auto-resume chat history. To resume an older handle, pass `--session <ID>` explicitly.
- **Project detection**: AnySearch identifies the current project from the nearest Git root (including worktrees) or the nearest directory containing `.ans/config.toml`, resolved to its real path. Outside a project, `--continue` and project-scoped `--list` are unavailable, while starting a new chat and `--list --unassigned` still work. Project resolution is for the local CLI only — servers never trust arbitrary paths sent by remote clients.
- **Shared MCP daemon neutral cwd**: the shared daemon runs in `~/.ans/mcp-neutral`, so new MCP `ans_chat` sessions have `projectRoot = null`; a project's `ans chat --list` does not show them (list with `--list --unassigned` and resume with `--session <ID>`), and `hitl.pending` queues land in the neutral directory rather than the project.
- Legacy sessions are never guessed into a project, and resuming a session from another directory does not rewrite its original project assignment.
- The `chat_projects` table tracks project roots, last-used timestamps, and completion state without modifying older sessions, budget ledgers, or archived research materials.
- `ans chat --list` flags damaged entries (missing file, corrupted line number, unsupported format version, mismatched session identity, or duplicate files) so one bad file never breaks the whole listing. Damaged entries cannot be resumed as healthy conversations.

## Scripting Mode (`-p` and `-c`)

- **`ans chat -p "<question>"`**: writes the answer and sources to stdout, followed by a research ledger line as the last line when the domain declares `[research]` (searches, deduplicated queries, pages read, distinct hosts, and failed calls; pages are `read/cap`, or `n/a` when no `fetch` tool exists); without research mode the stdout bytes are unchanged. The session handle and progress go to stderr. Exits nonzero if the session is busy or no answer is produced.
- **`ans chat -c`**: continues the interrupted turn in the current project's most recent session, using the same stdout/stderr split as `-p`. Outside a project, or to target a specific session, run `ans chat -c --session <ID>`. If no interrupted turn exists, the command explains why and exits nonzero.

## Concurrent Use of the Same Session

Every chat turn runs as a single leased attempt: acquire the session lease, record that the turn started, run, record the outcome, and release the lease. Because acquire and release cover the exact same scope, two processes cannot overwrite each other on exit — the second caller fails immediately at acquisition instead of recording a conflicting start.

When a session is already running elsewhere:

- **Non-interactive stdin** (pipes, scripts, CI, or `ANS_NO_INTERACTIVE=1`): fails immediately with exit code `1` and prints the busy session handle.
- **Interactive terminal**: prompts once:
  - Type `1`, `fork`, or `f` to **fork** the session into a new handle.
  - Type `2`, `wait`, or `w` to **wait** for the active run to finish (waits up to 2 minutes by default, configurable via `ANS_PI_LOCK_TIMEOUT_MS`).
  - Pressing Enter, typing anything else, or hitting EOF cancels without touching the session and exits nonzero.
- **MCP (`ans_chat`)**: has no interactive terminal, so contention fails immediately.

Underlying run locks do **not** wait by default; a caller must pass a positive wait budget (`waitMs` or `ANS_PI_LOCK_TIMEOUT_MS`) to wait.

### How Forking Works

Before forking, AnySearch runs the exact same read-only integrity check used for resuming. If the source session passes, it copies every complete record written up to that point into a new session handle — excluding any unfinished trailing fragment and leaving the original file untouched. The terminal prints the new handle so you can target it later with `--session <ID>`. The forked session inherits the original project assignment, while the current task's budget stays on the current execution.

### Ordering and Record Integrity Checks

Most-recent session ordering stays deterministic even within the same millisecond: sequence numbers increment strictly rather than breaking ties by handle string.

Before resuming any session, AnySearch reads the entire JSONL record and produces a read-only verdict without modifying disk:

- **Corrupted middle line**: rejected with the exact failing line number — a truncated history is never silently treated as complete.
- **Incomplete trailing line (no trailing newline)**: treated as a crash fragment from an interrupted write and ignored on read. Before the next append (and only after acquiring the write lock), that incomplete tail is truncated by **raw byte length** rather than decoded character count — avoiding an off-by-one bug where a split multibyte character would otherwise trim the previous line's newline and corrupt a valid message on the next turn.
- **Format version or unknown event mismatch**: if the header version differs from what this build supports (higher or lower, or omitted, which defaults to PI version 1) or contains an unknown event type, opening is rejected — no silent migration and no guessing.
- **Three-way identity check**: the session ID in the file header, the filename, and the requested handle must all match. A mismatch is rejected instead of silently opening a blank chat or attaching to the wrong conversation.

Rejected files are never altered by a single byte.

## Related Docs

- [domains.md](domains.md) — exit codes (including exit code `3` when `ans chat` has no usable model config).
- [ans-layout.md](ans-layout.md) — where `pi-sessions/` and `ans.db` live.
- [mcp-server.md](mcp-server.md) — how MCP `ans_chat` handles server-minted `sessionId` handles.
- [rag-adapters.md](rag-adapters.md) — how `ans chat` internal searches are indexed and recalled across sessions.
