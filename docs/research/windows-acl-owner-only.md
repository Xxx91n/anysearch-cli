# Windows owner-only ACLs: what mature projects do

Research note for [#711](https://github.com/Xxx91n/anysearch-cli/issues/711), the
construction ticket for the decision in
[#703](https://github.com/Xxx91n/anysearch-cli/issues/703). It answers one
question: when a CLI must make a database directory (and the SQLite sidecars
inside it) readable only by the current account on Windows, what does a
well-tested project actually do?

## The mental model: the directory is the boundary, not the file

SQLite derives `-wal`, `-shm` and `-journal` from the database path. It does not
verify who created them. If another local account can create a file in the
database's directory, it can plant a sidecar that the owner's SQLite will act on.

Primary source: the filelock advisory
[GHSA-9vhv-jxww-xfm5](https://github.com/tox-dev/filelock/security/advisories/GHSA-9vhv-jxww-xfm5)
(CVE-2026-112913). Two reproducible attacks:

- a `-wal` the owner cannot delete turns every open into
  `sqlite3.OperationalError: disk I/O error`;
- a hot `-journal` makes SQLite replay it and delete a file the journal names,
  a file of the owner.

The advisory's workaround is exactly the shape #703 chose: keep the database in
a directory other accounts cannot create files in — `%LOCALAPPDATA%`, the
per-user `%TEMP%`, or "a directory with inheritance removed and only the owner,
`SYSTEM` and `Administrators` granted".

## The `icacls` shape every implementation converges on

- **File**: `(F)`; **directory**: `(OI)(CI)(F)`. `(OI)` object-inherit and
  `(CI)` container-inherit are the mechanism by which a sidecar created minutes
  after startup is born restricted.
- Remove inheritance (`/inheritance:r`), *then* remove explicit broad grants by
  SID (`/remove:g` for Everyone `S-1-1-0`, Authenticated Users `S-1-5-11`,
  Users `S-1-5-32-545`), *then* `/grant:r` the owner SID plus SYSTEM
  (`S-1-5-18`) and Administrators (`S-1-5-32-544`).
- Why `/remove:g` is required and not optional: `/inheritance:r` drops only
  *inherited* ACEs, and `/grant:r` replaces only the *named* principal's ACE. A
  pre-existing explicit `Everyone:(R)` survives both. Deny ACEs are avoided
  because a deny can catch the owner through group membership.
- Numeric SIDs are `*`-prefixed so the result does not depend on the OS display
  language (`SY`, `BA` are localized).
- Call `icacls`/`whoami` by absolute `%SystemRoot%\System32` path, never through
  `PATH`, so a hijacked `PATH` cannot substitute the tool during the hardening
  window.

Primary sources:

- Cotal `packages/core/src/secret-fs.ts` — `hardenPrivate`: `BROAD_SIDS`, file
  `(F)`, directory `(OI)(CI)(F)`, `%SystemRoot%` tools, `*<SID>` grants. It also
  documents the core premise: on Windows Node honours only the write bit, so a
  file written with `mode: 0o600` inherits its parent's ACL and is not private.
  <https://github.com/Cotal-AI/Cotal/blob/main/packages/core/src/secret-fs.ts>
- gstack `file-permissions.ts` (summarized in #703): same `(F)`/`(OI)(CI)(F)`
  split, warn once on the first failure, skip symlinked directories, never
  hard-change a pre-existing shared directory.
- `@groeponline/opencodex` `windows-secret-acl.ts`: same SID list. Its one extra
  lesson is ordering — grant the owner ACE *before* `/inheritance:r` so a later
  timeout cannot leave a protected zero-ACE DACL. The owner of a file can always
  rewrite its DACL, so this is a hardening detail, not a correctness gap; #711
  keeps the ticket's single-command order.

## SDDL read-back, not POSIX mode

`icacls <path> /save <tmp>` writes the security descriptor as SDDL (UTF-16LE).
Read the `D:` line and parse it. The ACE flags field is a run of **two-letter
tokens**, not letters to search for:

- `ID` = inherited; `OI` = object inherit; `CI` = container inherit;
  `IO` = inherit-only; `AI` = auto-inherited.
- Searching the raw string for `"I"` is wrong: a freshly set directory ACE is
  `D:PAI(A;OICI;FA;;;...)`, which contains `I` inside `OICI` and is not
  inherited. This is the bug #711 step 3 fixes.
- A child that inherited from a protected root reads as
  `D:AI(A;ID;FA;;;...)` — no `P`, with `ID`. That is correct for a child; only
  the root itself must be a protected DACL (`P` present).

## Performance: the root pass is a cold-start cost, not a per-command cost

Measured in #703 on the reviewing machine: `whoami /user` 350–900 ms; `icacls`
grant 110–200 ms; `/save` read-back 130–220 ms; one set+verify ≈ 0.5–1.3 s.
That is why the root ACL is applied once and its outcome cached in
`~/.ans/.permissions.json`; the hot path reads that small file and spawns no
subprocess.

## What this means for #711

- Apply an inheritable owner-only DACL to each existing user root
  (`~/.ans`, and the pre-#323 roots while they still exist).
- Let SQLite sidecars inherit; do **not** chase `-wal`/`-shm`/`-journal` per
  command.
- For a custom `ANS_DB_PATH` outside the user root, protect the main DB once
  when this call creates it, plus any sidecars present at that moment; never
  change the operator's parent directory.
- Keep credentials fail-closed; keep DB and token best-effort with one visible
  warning per process.
- Node's `fs.chmod`/`stat.mode` do not express a Windows ACL, so a Windows check
  must read the DACL back and parse it.