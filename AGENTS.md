# AGENTS.md — anysearch-cli

AnySearch is an agent CLI (`ans`) that works inside one domain only. It keeps retrieval results tied to their sources, filters them against a strict domain allowlist, and abstains when no results pass. Provider-generated answers (such as Exa or Tavily answer mode) bypass that filter and are marked unverified. `GLOSSARY.md` is the single source of truth for domain terms.

## Core commands

- `pnpm install --ignore-scripts` — install dependencies (`better-sqlite3` ships a prebuilt binary, so no `node-gyp`).
- `pnpm -r check` / `pnpm -r test` / `pnpm -r build` — run checks, tests, or builds across all workspace packages via turbo. For source MCP dev, run `node --import tsx apps/mcp/src/index.ts --help` directly, or `pnpm -C apps/cli build` then `node apps/cli/bin/ans.cjs mcp --help` for the product route; rebuild after MCP or hook edits. Root `pnpm test` runs `build` first (which runs `gen:configs` and `gen:capability-docs`).
- `pnpm gate` — local merge gate (`turbo run check` then the full test suite) on a branch containing current `origin/main`.
- `pnpm hooks:install` / `pnpm hooks:status` — install or inspect the local `pre-push` hook (use `pnpm -w ...` from a subdirectory; details in `scripts/preflight-hooks.mjs`).
- `node scripts/preflight-test.mjs --dry-run` / `--full` — preview or force the full push-gate suite. Self-test groups live in `gateGroups()` (`scripts/preflight-test.mjs`); CI runs every `scripts/test/*.test.mjs` in `.github/workflows/ci.yml` (`check-build`).
- Operational scripts (`scripts/dep-age-status.mjs`, `scripts/ship-gate.mjs`, `scripts/installed-acceptance.mjs`, `scripts/dsh-approval-acceptance.mjs`, `scripts/sync-version.mjs`): read each script's top comment for usage and options.
- Guard checks (`scripts/check-url-policy.mjs`, `scripts/check-pi-boundary.mjs`, `scripts/check-pi-version.mjs`, `scripts/check-skills.mjs`, `scripts/check-version-lockstep.mjs`, `scripts/check-version-rules.mjs`, `scripts/check-docs-install.mjs`, `scripts/check-workflows.mjs`): read each script's top comment for scope and exit codes.
- Offline & live evals: `pnpm -C packages/store eval --offline`, `pnpm -C packages/store eval:live-report`, and `pnpm -C packages/kernel eval:facts`.

## Hard gates & PI red lines

- **Commit / Push / Merge** (full policy: `docs/agents/gate-rules.md`): commits run no tests; pushes run the pre-push gate where `skipped` (`docs` or `unowned`) is never a pass. Set tool timeouts to `0` or `>= 600s` for pushes and `0` or `>= 900s` for full runs (`@anysearch-cli/store` alone takes ~4m15s).
- **Merge discipline**: before any non-docs merge, rebase onto current `origin/main`, pass `pnpm gate`, and verify CI `check-build` is green (`main` has no GitHub required status checks).
- **PI pinning & boundary** (full policy: `docs/agents/pi-governance.md`): pin all four `@earendil-works/pi-*` packages to one exact version in `pnpm-workspace.yaml` `catalog` only (`scripts/check-pi-version.mjs`); direct `@earendil-works/*` imports in `src/` stay inside the 9 allowlisted files (`scripts/check-pi-boundary.mjs`).

## Layout & Docs rules

- Shared libraries: `packages/kernel`, `packages/store`, `packages/retriever`, `packages/embedding`. User entry points: `apps/cli`, `apps/mcp`, `apps/plugin`, `apps/dsh-plugin`. Manual provider probes live in `providers/` (`node <file>`, outside the build). Agent notes live in `docs/agents/`.
- In `packages/store`, leaf modules accept a `Database` handle and never open separate connections; `SqliteSessionStore` is the facade forwarding port methods to leaf modules.
- When a doc points to another location, write file path + section heading or symbol name, never a line number (#420).
- Versioning rules live in `docs/publishing.md` (`0.x versioning` section): patch is the default until 1.0.0, minor is for breaking changes or a user-perceivable big theme, major stays 0. The release sequence is in `docs/publishing.md` (`Sequence` section).
- Evaluation evidence belongs in `docs/eval/`, never `.scratch/` (format and exceptions: `docs/agents/eval-evidence.md`). Do not add a README inside `docs/eval/` (#665) or an ADR directory under `docs/` (#621).
- Never add internal repo rules to shipped `apps/plugin/AGENTS.md`.

## Gotchas

- `better-sqlite3` loads a prebuilt `.node` binary; `allowBuilds` keeps it `false` in `pnpm-workspace.yaml` on purpose (enabling it requires MSBuild + ClangCL).
- `pnpm` version is pinned in one place — `packageManager` in root `package.json` — and enforced by `pmOnFail: error` in `pnpm-workspace.yaml`. A mismatch stops immediately instead of rewriting the lockfile.
- Keep `blockExoticSubdeps: true`, `trustPolicy: no-downgrade`, and the release-age policy intact in `pnpm-workspace.yaml` (`scripts/ship-gate.mjs` step E6 enforces both literal values and blocks release-age bypasses; wait for release age instead of loosening). Dependabot npm coverage is pinned by `scripts/test/dependabot-coverage.test.mjs`.
- Use plain `git` (and `gh` for pull requests). Never push without explicit instruction.
- Host hook traps: Codex accepts only `hookSpecificOutput`; Antigravity sends camelCase JSON on stdin and treats an empty `{}` on `PreToolUse` as DENY. See `apps/plugin/src/hooks/adapters/` and host integration docs in `docs/`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues. Use the `gh` CLI for everything. See `docs/agents/issue-tracker.md`.

### Triage labels

There are five triage roles, and each label string is the role name itself. See `docs/agents/triage-labels.md`.

### Domain docs

This repo has one context: a single `GLOSSARY.md` at the root. See `docs/agents/domain.md`.
