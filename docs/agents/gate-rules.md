# Gate Rules

Commit, push, and merge testing rules for `anysearch-cli` (#367, #671).

**Who does what:** the local push gate catches mistakes early; it is neither the sole gatekeeper nor a full-suite fallback. Seeing CI's `check-build` (`Build and test all packages`) turn green before merging is what clears a merge.

## Three stages

### 1. Commit

A commit runs no tests. There is no commit hook in this repo, so rewording messages or splitting commits costs no test run.

### 2. Push

The local pre-push hook (`scripts/hooks/pre-push-user`, installed via `pnpm hooks:install`, inspected via `pnpm hooks:status`) runs `node scripts/preflight-test.mjs --pushed`. `planPreflight` in `scripts/preflight-plan.mjs` classifies every push into one of seven modes:

- **`none`**: no changed files. Runs nothing and exits `0`.
- **`incremental`**: changed workspace packages plus every package that depends on them, tests only (never `turbo run check`, so it cannot catch base-branch type drift — that belongs to the merge gate, #480). One package keeps its upstream-test edge: `@anysearch-cli/dsh-plugin#test` depends on its dependencies' test tasks because its tests read `apps/plugin`'s built `dist/hooks` while `apps/plugin`'s `pretest` rebuilds that directory — running side by side reads a half-written directory (#490). Every other package runs only its own tests. When a push touches both workspace packages and a `ROOT_READERS` file, both sets run.
- **`readers`**: root files listed in `ROOT_READERS` (`scripts/preflight-plan.mjs`) whose readers are pinned by tests (not by a build copy, since turbo caches builds and root-only changes do not enter that hash). Today that covers `domains/*.toml`, root `eval-badcases.json` / `eval-golden.json` / `eval-looks.json`, and root `AGENTS.md` (which `@anysearch-cli/store`'s docs-golden test checks on disk even though nothing reads its prose) (#489). Changing only those runs the reader packages with no dependents.
- **`docs`**: every changed file matches `isDocumentation` in `scripts/preflight-plan.mjs` (boundary below). Runs nothing, prints `skipped`, and exits `0`. A docs-plus-code push drops the docs and still runs the code's packages.
- **`unowned`** (reported as `advisory` by `pnpm hooks:status`): any file outside workspace packages and outside `isDocumentation` / `ROOT_READERS` — such as `scripts/`, the lockfile, root `package.json`, `turbo.json`, `pnpm-workspace.yaml`, `.github/`, and `.gitignore`. Runs **no tests** (even when the same push also touched a workspace package), prints `skipped` naming why it skipped, which files had no owner, and that CI `check-build` owns that coverage, then exits `0`.
- **`full`**: forced via `node scripts/preflight-test.mjs --full` or `ANS_PUSH_GATE=strict` (or `--full` in the hook). Runs every self-test group in `gateGroups()` (`scripts/preflight-test.mjs`), each as its own run naming the group and test count and blocking before the workspace suite if any group is red, then runs the full workspace suite. Non-full pushes skip the self-test groups (even for changes under `scripts/`) because they do not fit a pre-push budget; CI runs all `scripts/test/*.test.mjs` in `check-build`.
- **`broken`**: the gate cannot read the repository or change set — unreadable or invalid workspace `package.json`, a change under a workspace `package.json` missing `name` (or no named workspace packages at all), missing or unreadable `pnpm-workspace.yaml`, a `ROOT_READERS` entry naming a package that no longer exists (`no workspace package named:`), or refs git cannot read. Runs no tests, prints `blocked`, the reason, the fix (for unreadable refs: `git fetch origin`, then `git remote set-head origin -a` if `origin/HEAD` is still missing), and the escape hatch `git push --no-verify`, then exits `2`.

**Skipped is never a pass.** Neither `docs` nor `unowned` prints green, and neither is evidence that a change is good. To force a full local run anyway, run `node scripts/preflight-test.mjs --full` or set `ANS_PUSH_GATE=strict`.

**Sandbox, budget, and output file:** every test run points `HOME` / `USERPROFILE` at a throwaway temp dir and strips repository git env vars (`GIT_DIR`, etc.), so a test that forgets its own sandbox cannot touch `~/.ans` or commit into your checkout. A green run deletes the temp dir; a red run keeps it and prints the path. The suite runs under `ANS_PUSH_GATE_TIMEOUT` seconds (`600` by default), prints a heartbeat every 15 seconds, and saves full output to a timestamped temp file labeled `full output`, `partial output (the run did not finish)`, or `incomplete output file` — kept on failure, timeout, or interrupt, deleted on green.

**Exit codes (`preflight-test.mjs` and `hooks:status`):**

- `0` — skipped or passed
- `1` — tests failed or timed out (hitting `ANS_PUSH_GATE_TIMEOUT` kills the process tree, keeps the output file, and exits `1` — never a pass)
- `2` — the gate itself is broken or could not run (unreadable repo, unreadable change set, invalid `ANS_PUSH_GATE_TIMEOUT`, failed to start `pnpm` or self-tests — meaning nobody looked, not red code; `pnpm hooks:status` uses `2` the same way)
- `130` / `143` — `SIGINT` / `SIGTERM` preserved

**Tool `timeout` rule:**

- When a tool or agent runs a push, set the tool timeout to `0` (no cap) or `>= 600` seconds.
- When running the full suite (`--full` or `ANS_PUSH_GATE=strict`), set it to `0` or `>= 900` seconds.
- Reason: `@anysearch-cli/store` alone takes **4m15s** on a normal run, and the full suite takes 6–9 minutes on Windows. A default 300-second tool timeout kills a passing run and makes it look like a red gate.

### 3. Merge

- **Wait for CI `check-build` (`Build and test all packages`) to be green on the current head before merging.** If it is still running, unexpectedly skipped, or red, do not merge. **Be honest about enforcement: no machine enforces this.** `main` has no required status checks, so GitHub allows merging while CI is running or red. Holding this line is strictly on the person merging.
- Before every non-docs merge: rebase onto current `origin/main`, run `pnpm gate` locally (`turbo run check` plus the full suite), wait for both `pnpm gate` and CI `check-build` to pass, and merge right away. A green run on a tree that does not contain current `origin/main` does not count: two PRs can each pass on their own base and still break the merged tree because tests run via `tsx` and never typecheck (#480). Do not merge while `main`'s latest push run is red.
- **Docs-only exception (`isDocumentation` in `scripts/preflight-plan.mjs`):** `docs/` (except `docs/eval/`) plus `README.md`, `README.zh-CN.md`, `GLOSSARY.md`, and `CHANGELOG.md`. `apps/plugin`'s markdown and `domains/docs.toml` are product assets, and `docs/eval/` is evaluation evidence — tests read both, so neither counts as documentation. CI calls the same function in `.github/actions/setup`: a docs-only PR skips package lanes and needs no extra full run before merge (unconditional lightweight checks in `check-build` still run).
- For code changes, CI skips lanes whose declared packages in `LANES` (`scripts/ci-changes.mjs`) the change cannot reach; a push to `main`, manual dispatch, or a root-file/unowned change runs every lane. Lane selection only saves CI minutes — it never replaces a current-base run before merge, and a green incremental push only covers the packages it touched.

## Branch protection and recorded decisions

Branch protection on `main` blocks merging only while a review conversation is unresolved (`gh pr merge` refuses with `base branch policy prohibits the merge`); `enforce_admins` is off, so `--admin` can bypass that. `required_status_checks` is intentionally empty, and locally `--no-verify` (or a ref delete) can bypass the pre-push hook. Four decisions are on record:

1. **No `required_status_checks` on `main` (#671, #674):** we considered making `check-build` (ubuntu and windows) required status checks and decided against it. `check-build` already lists all eight packages in `LANES` (`scripts/ci-changes.mjs`), so every non-docs change runs the full suite in CI — making it required would not close a coverage gap. For a solo repo where the maintainer reads CI before merging, required checks only block accidental early clicks at the cost of tying every merge to CI flakes.
2. **Private-repo history (#58, #59):** earlier, when the repo was private, we also rejected making it public or paying for a higher GitHub plan solely for branch protection. The repo is now public and required checks would be free, yet we keep them off for reason (1).
3. **Hook verification (#67):** we verified by pushing an intentionally failing commit that the `pre-push` hook actually blocks a push unless `--no-verify` is passed ([closeout comment on #67](https://github.com/Xxx91n/anysearch-cli/issues/67#issuecomment-6431860529)).
4. **Tag rulesets for identity and immutability (#1099, #1107):** two `v*` tag rulesets on `refs/tags/v*` protect tag refs, while semantic checks stay in CI (`check-version-rules` at bump time and `check-version-rules --tag` first in the release workflow). `v* tag creation` allows creation only for maintainer `Xxx91n` (bypass `always`, actor id `238613278`); `v* tag immutability` blocks update, deletion, and force-push with no bypass. A wrong tag cannot be moved or deleted: if the root version is ahead of the tag, keep it and push a new annotated tag for it; otherwise set the root version to the tag's version or bump patch from the tag's version and push a new annotated tag. Historical `v0.4.0` Release backfill was a one-time manual action.

## Advisory lane (`spaced-path`)

`spaced-path` (#358) is advisory: it is not in `.github/workflows/release.yml`'s wait list or `FAMILIES` in `scripts/check-runs-verdict.mjs`, so a red run does not block a release.
