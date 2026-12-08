# PI Governance

Rules for pinning, integrating, upgrading, and rolling back the PI agent kernel (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-telemetry`). Full background and decision record: #908.

## Single-source version pinning

- All four PI packages must share one exact version — never use `^` or `~` ranges.
- The version is written in one place only: the `catalog` block in `pnpm-workspace.yaml`.
- All four workspace manifests (`apps/cli/package.json`, `apps/mcp/package.json`, `packages/kernel/package.json`, `packages/store/package.json`) and the four PI lines under `overrides` in `pnpm-workspace.yaml` must stay `"catalog:"` / `'catalog:'`.
- When upgrading, edit only the four `catalog` lines in `pnpm-workspace.yaml` and regenerate `pnpm-lock.yaml`. Do not edit the workspace `package.json` manifests.
- Automated guards:
  - `node scripts/check-pi-version.mjs` — verifies catalog parity, all ten `"catalog:"` declarations, `overrides`, and lockfile convergence. Runs in CI `check-build` (not in local `pre-push`, because the root lockfile is unowned and skips locally).
  - `node scripts/ship-gate.mjs` — rejects any leaked `catalog:` or `workspace:` protocol in packed manifests.
  - `node scripts/check-pi-boundary.mjs` — enforces the direct import allowlist (see below).

## Direct import boundary

- Direct imports of `@earendil-works/*` under `apps/*/src` and `packages/*/src` (static `import`, `export ... from`, and dynamic `import()`) are restricted to the 9 allowlisted files checked by `scripts/check-pi-boundary.mjs`:
  - `packages/kernel/src/pi-runtime.ts`
  - `packages/kernel/src/pi-sdk.ts`
  - `packages/kernel/src/pi-session-record.ts`
  - `packages/kernel/src/llm-init.ts`
  - `packages/kernel/src/pi-session-recovery.ts`
  - `packages/kernel/src/chat-attempt.ts`
  - `packages/kernel/src/message-text.ts`
  - `packages/kernel/src/fetch-tool.ts`
  - `packages/store/src/observation.ts`
- `packages/kernel/src/pi-session-record.ts` may use type-only imports (`import type` or inline `type`) only; value imports (including dynamic `import()`) fail the guard so listing and record judgment never load PI at runtime.
- Allowlist entries that no longer import PI also fail the guard (stale-entry ratchet).
- `test/` directories are excluded so contract tests can import real PI packages.

## When to upgrade

Do not chase every upstream minor release. Upgrade when whichever of these arrives first:

1. Upstream fixes a bug or security vulnerability that affects this repo;
2. We fall 3 minor versions behind the latest upstream stable release;
3. Right before starting a formal experiment, upgrade to a vetted release.

Standing rules:

- Spend ~10 minutes once a month scanning upstream release notes.
- Never upgrade during an active formal experiment, so experiment results stay comparable.
- Only the repository owner approves an upgrade.

## Five-step upgrade acceptance SOP

Before editing anything, confirm two preconditions:

- The target version has been on npm for at least 2 days (`minimumReleaseAge` in `pnpm-workspace.yaml` blocks younger releases).
- Upstream `CURRENT_SESSION_VERSION` is still `3`. If it bumped to `4`, stop and re-evaluate — upgrading past a format bump breaks rollback compatibility.

Put the upgrade in one commit (the four `catalog` lines in `pnpm-workspace.yaml` plus `pnpm-lock.yaml`). The upgrade is complete only when all five steps pass:

1. Regenerate `pnpm-lock.yaml`, then run `node scripts/dep-age-status.mjs` and confirm exit `0` (all newly resolved packages cleared the release-age window).
2. Run the six PI boundary test suites in `packages/kernel/test/` (`pi-contract-*.test.ts`) plus `pi-sdk-contract.test.ts`, `pi-hooks.test.ts`, and `pi-session-strict*.test.ts` against the candidate version.
3. Pass `pnpm -r check`, `pnpm gate` (on a branch containing current `origin/main`), CI `check-build`, and `node scripts/installed-acceptance.mjs` (a green CI proves packability, not behavioral correctness by itself).
4. Complete all 5 manual checks:
   - Official provider models in PI's catalog resolve cleanly for `openai`, `anthropic`, and `google`;
   - All three custom endpoint protocols (`chat`, `messages`, `responses`) work;
   - An older session record resumes cleanly;
   - A forced context compaction succeeds;
   - Mid-turn abort cancels cleanly.
5. Record all evidence and outcomes in the upgrade ticket (see **Per-upgrade bookkeeping** below).

## Rollback SOP

As long as `CURRENT_SESSION_VERSION` has not changed, the previous PI version can read session records written by the newer version without data migration.

If full green is not reached within one day of upgrading, roll back immediately instead of leaving `main` red:

```sh
git revert <upgrade-commit>
pnpm install --frozen-lockfile
pnpm gate
```

## Session record format judgment

- Disk directory scanning, resolving which file belongs to a session, pre-open record judgment (`judgePiSessionRecord`), truncating an incomplete tail after acquiring the write lock, and copying a full record when a session is busy or forked all live in `packages/kernel/src/pi-session-record.ts`.
- Normal open, append, compaction, and crash recovery continue to call PI's public `SessionManager` methods.
- Format version checks use strict equality (`===`): `PI_SESSION_FORMAT_VERSION` (currently `3`) against `CURRENT_SESSION_VERSION`.
- All 11 record entry types are exhaustively locked at compile time via `SessionEntry["type"]`; an unknown upstream entry type breaks `pnpm -r check`.
- On first SDK load, `assertPiSdkCompatibility` in `packages/kernel/src/pi-sdk.ts` verifies the version and required methods.
- On any mismatch — higher or lower format version, unknown entry type, or disagreement among the file header, filename, and explicit session handle — refuse to resume without changing a single byte of the file. Never auto-migrate and never silently start a fresh empty conversation. `ans chat --list` still lists the record read-only and states the reason.

## Agent hook surface (`finishTurn` only)

- After `createAgentSession`, `packages/kernel/src/pi-runtime.ts` wraps only `agent.finishTurn` and patches no other hook.
- Injecting supplementary search results into the next turn uses PI's official `pi.on("context")` event (modifies only the messages sent to the model for that turn; never rewrites the session record).
- Four protections must never be removed:
  1. Read and write through public types — no `as any`;
  2. Check that `finishTurn` is writable and its original value is a function before wrapping;
  3. Keep the four real-session end-to-end tests in `packages/kernel/test/pi-hooks.test.ts`;
  4. Throw an error if a normal turn finishes without triggering `finishTurn` — never silently treat it as normal.

## Model catalog rules

- Never maintain a hand-written static model list in the repo (see the `Design:` note at the top of `apps/cli/src/commands/llm.ts`).
- `ans llm models [provider]` reads PI's built-in model catalog directly and prints context window sizes; `ans llm` shows providers and auth status only.
- `ans llm set <provider> <model>` requires an explicit model name and validates it against the catalog for official endpoints, rejecting unknown models.
- Catalog validation is skipped (allowing arbitrary model names) only when a custom endpoint pair is configured: `ANS_LLM_BASE_URL` + `ANS_LLM_API` in the environment, or `base_url` + `api` under `[llm]` in the user config file. Setting only the base URL without `api` fails immediately.
- Context window defaults to the catalog value and can be overridden with `ANS_LLM_CONTEXT_WINDOW`.

## Adopting upstream features

Adopt a new upstream PI feature only when at least one of two conditions holds:

1. It lets us delete an equivalent block of our own code;
2. It directly fixes a confirmed bug or concrete capability gap.

Do not upgrade solely to adopt a new feature, and do not directly import a package that was previously only a transitive dependency just to use a new feature.

## Per-upgrade bookkeeping

This file holds standing rules only. For each upgrade, record the details in that upgrade's ticket (template: #905): target version, date, upstream features adopted or declined, commands run with exit codes, skipped checks, manual 5-item results, and the rollback commit SHA.
