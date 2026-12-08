# Publishing

## OIDC trusted publishing (0.0.4 and later)

`release.yml` has a `publish` job. It runs when a tag is pushed and after
`release-gate` is green. The job has `id-token: write`. npm ≥11.5.1 does the
OIDC handshake itself and emits sigstore provenance. **No `NPM_TOKEN` exists
anywhere.**

The npm CLI itself comes from the lockfile: the root `package.json` has
`npm@11.6.1` as a devDependency, and the publish job runs it as
`pnpm exec npm ...`. The registry-installed `npm i -g npm@...` step is gone, so
the job that holds `id-token: write` runs an executable whose `integrity` hash
comes from `pnpm-lock.yaml`, not whatever the registry serves at publish time.

### Maintainer setup (one time, fill it in exactly)

Do this for each current publishable package (`@anysearch-cli/cli`,
`@anysearch-cli/embedding`,
`@anysearch-cli/dsh-plugin`). Read "First publish of a NEW package" below
before you try to save its trusted-publisher row.

1. Go to npmjs.com, open the package page, then **Settings** →
   **Publishing access** → **Trusted Publisher** → **GitHub Actions**.
2. Fill in exactly:
   - Repository owner: `Xxx91n`
   - Repository name: `anysearch-cli`
   - Workflow filename: `release.yml`
   - Environment: *(leave empty — the job has no environment)*
3. Save. The package must already exist on npm. It does, because 0.0.3 was
   published by hand.

After the setup, the release sequence is:

```bash
# 1. node scripts/sync-version.mjs <version> on a branch; it rewrites the root
#    manifest, every workspace copy, plugin.json and MCP_CLIENT_VERSION, then runs
#    check-version-lockstep. Commit, push, and merge after check-build and ship-gate
#    are green
# 2. tag the merged commit (authorized step) — the tag must be v<root package.json version>
git tag v0.0.4 && git push origin v0.0.4
# 3. tag push → release-gate checks the tag and the seven legs, spends the one OF look,
#    and appends the look row to the release-ledger branch
# 4. publish job runs → npm + provenance
```

The real eval look ledger is the `release-ledger` branch. The tag run restores it
before the eval and pushes the appended row after the gate; no pull request is
involved. `eval-looks.json` on `main` stopped at that switch and is no longer updated.

A rerun reuses a fresh row for the same fingerprint and commit only when it is
shippable (pass/warn), and it must be within 30 days. A red row is recorded but not
reused: a deliberate rerun spends a new look on the same code. A commit gets at most
two non-shippable looks (code red, integrity failure, or fingerprint mismatch; the
first run plus one retry); after that, fix the named cause and tag a new commit.
If the `release-ledger`
push fails, the gate is red and publish does not run; the row is in the run log.
Before pushing it by hand, pause other `v*` tag runs and check that the highest look
on `release-ledger` is still N-1, where N is the missing row's look. If it moved,
resolve the duplicate look before adding the row.

Check the result afterwards:

```bash
npm view @anysearch-cli/cli@0.0.4 --json | jq '{version,license,dist}'
npm view @anysearch-cli/cli@0.0.4 dist.attestations --json   # sigstore provenance
npm i -g @anysearch-cli/cli@0.0.4 && ans --version && ans doctor
```

If a publish goes wrong, do not reach for `npm unpublish`. First classify
the failure under "Publish failure classification" below (C1/C2a/C2b/C3),
then patch forward. Running `npm unpublish @anysearch-cli/<pkg>@<ver>` inside
the 72h window is only for catastrophic accidents.

## Manual first release (0.0.3 — historical, D-006)

npm `0.0.3` was a **manual** first release. No `release.yml` provenance was
emitted (D-006; this is a known consequence, not a defect. Provenance needs
a cloud-hosted runner, and a manual `pnpm publish` does not have one).

## Publish set

There are three release packages, all with `publishConfig.access: "public"`
(`@anysearch-cli/dsh-plugin` also declares `provenance: true`):

| package | shape |
|---|---|
| `@anysearch-cli/cli` | complete product: CLI, MCP, hook service, adapters and resources; shared libraries are bundled, embedding remains an optional peer |
| `@anysearch-cli/embedding` | real dist build (`publishConfig.exports` swaps `src` → `dist/index.js` at pack) |
| `@anysearch-cli/dsh-plugin` | esbuild ESM bundle (`lib/index.js` + `cordis.patch.yml` + `AGENTS.md`; `@deepseek-ai/*` external — host-provided at runtime, never bundled) |

The separate MCP/plugin package directories remain source modules and regression
fixtures. New releases publish their commands inside the complete CLI product,
not as independently versioned application copies (#297 S1). Historical npm
packages are left intact; upgrading the old three-package layout belongs to
#311. The release workflow still requires an explicitly authorized tag; this
change does not publish or migrate anything.

`kernel`, `store`, and `retriever` are never published. Bundling makes them
build-time only. `@anysearch-cli/embedding` is `peerDependencies` +
`peerDependenciesMeta.optional`: it is never installed automatically, there is
no warning when it is missing, and installing it by hand turns on the vector
path (FTS-only is a supported state).

## First publish of a NEW package (pre-publish path, D-003)

OIDC trusted publishing needs the package to EXIST on npm already. The
trusted-publisher row attaches to an existing package page. A brand-new
package therefore goes through four steps before the normal release. This
follows the 0.0.3 manual-first precedent and is now written down for
dsh-plugin@0.0.8:

1. **Manual first publish (user action).** Check out a commit where the
   package is ready to publish at the pre-bump version (for dsh-plugin:
   private:false + publishConfig + `version: 0.0.7`). Then run
   `cd apps/dsh-plugin && pnpm publish` (or `npm publish <packaged tgz>`
   against the verified tarball). The published artifact is the REAL
   package, never a placeholder shell. A local manual publish emits no
   provenance (the D-006 consequence class, recorded).
2. **Configure the Trusted Publisher on npmjs.** Package page → Settings →
   Publishing access → Trusted Publisher → GitHub Actions: repository owner
   `Xxx91n`, repository name `anysearch-cli`, workflow filename
   `release.yml`, environment *(empty)*. **Since 2026-05-20 npm also requires
   an explicit allowed-actions selection. Tick `npm publish`** or the OIDC
   exchange is rejected. (Trusted Publisher slots: up to 10 per package.)
3. **Tag the version.** Run `git tag v0.0.8 && git push origin v0.0.8` (user
   action) once steps 1 and 2 are confirmed. The tag must name the root
   `package.json` version exactly (`v<version>`); a `v*` tag whose version
   differs from the root reds `release-gate` before `npm publish` runs, and a
   tag without the `v` prefix never triggers the workflow at all. The publish
   job then ships all
   three packages through OIDC + sigstore provenance. dsh-plugin's provenance
   coverage starts at 0.0.8; the manual 0.0.7 has none.
4. **Verify.** Run `npm view @anysearch-cli/dsh-plugin dist.attestations`,
   then install the published version and run a smoke check.

**No-go branch — do NOT ship a partial manifest.** If step 1 or step 2 is
not ready, the v0.0.8 tag SLIPS (postponed). Do not drop dsh-plugin from the
pack list just to get the tag out. A tag whose OIDC step hits `ENEEDAUTH` on
a new package is a red release run, and editing the list by hand under time
pressure is exactly how manifests drift.

**What provenance proves, and what it does not.** Sigstore provenance attests
**origin** — which repo, workflow, and ref produced the artifact. It does
NOT attest **integrity**: it does not prove the source tree was unmodified,
or that the deployed artifact is bit-for-bit the one that was reviewed.
Treat provenance as a supply-chain **attribution** signal, not a tamper
seal. Integrity assurance still comes from review and the gates above.

## Sequence

1. `pnpm install && pnpm build` (turbo builds all; every publishable package's
   `prepack` rebuilds its output during packing, so a pack never ships stale
   or missing `dist/` / `lib/`).
2. On a branch, run `node scripts/sync-version.mjs <version>`; it writes the root
   manifest, every workspace copy, `apps/plugin/.claude-plugin/plugin.json` and
   `MCP_CLIENT_VERSION`, then runs `check-version-lockstep`. Commit, push, and
   merge to `main`; wait for `check-build` and `ship-gate` on that merge commit.
   Do not run `pnpm -r publish` by hand.
3. `git tag v<version> && git push origin v<version>` on the merged commit — the
   tag push runs the eval gate and publishes.

## Publish failure classification (D-004)

The release workflow publishes three tarballs one after another. npm cannot
publish several packages atomically, so a failure in the middle leaves a
partially landed set. Classify the case before you act:

- **C1 — zero packages landed** (for example, the OIDC/trusted-publishing
  step fails on the first package). Fix the cause, then run `gh run rerun` on
  the same tag. The R1 idempotent skip makes a rerun a no-op for anything
  that already landed. A rerun reuses the look row already on `release-ledger`
  when it is fresh and shippable (pass/warn); a red row is not reused, so a
  deliberate rerun spends a new look, and a commit gets at most two non-shippable looks.
  If the earlier run could not push its row, pause other `v*` tag runs, check the
  highest look is still N-1, then add it from that run's log.
- **C2a — partial set, infrastructure cause** (runner or network failure
  after N packages). Fix the cause and rerun. Landed packages skip through
  R1, the rest publish, and the set heals itself.
- **C2b — partial set, published content is bad** (for example, a broken
  tarball landed). **Patch forward, never unpublish.** Fix in the tree, bump
  to the next patch version, tag, and republish. The bad version stays in
  registry history by design.
- **C3 — all three landed, but install/smoke fails.** Run `npm deprecate` on
  the bad version with a pointer message, then patch forward. Deprecation
  warns installers without rewriting history.

**Unpublish boundary** — `npm unpublish` is only for catastrophic accidents
(credential leak, wrong-package publish, license violation). It is never the
first response to a failed or partial release. It rewrites registry history,
breaks lockfiles that already resolved the version, and the 72h window makes
it fragile under pressure. The default is to patch forward.

## Install verification (within the 72h unpublish window)

The npm CLI has **no release-age gate**. `min-release-age` is unknown
project config to npm 11: npm warns about it and ignores it. So a freshly
published `@anysearch-cli/cli` can be installed right away. Check it yourself
inside the unpublish window by installing the exact version:

    npm i -g @anysearch-cli/cli@0.0.3          # exact version — there is no npm age gate to override
    npm i -g @anysearch-cli/embedding@0.0.3    # optional peer package

Or install the packed tarballs directly (ship-gate step 4b/4c does exactly
this). Then drive the same commands that install-smoke drives:

    ans --version && ans doctor && ans domain docs && ans doctor

Release-age gating exists only on the **pnpm side, for installs run inside
this repo**. `pnpm-workspace.yaml` pins `minimumReleaseAge: 2880` (minutes,
which is 2 days; verified through `pnpm config get minimum-release-age`). The
repo `.npmrc` still has `min-release-age=2`. It does nothing: npm treats it
as unknown config, and pnpm v11 reads `.npmrc` only for auth/registry keys
(`pnpm config get` returns `undefined` for it). It is kept as a record of
intent. The working gate is in `pnpm-workspace.yaml`. Registry consumers are
unaffected either way, because a repo `.npmrc`/`pnpm-workspace.yaml` never
reaches `npm i -g` users.

### Why `pnpm install` can reject a fresh lockfile (#256)

The age gate rejects every dependency version published less than two days
ago, including ones pnpm itself resolved a minute earlier. A lockfile that
adds or upgrades a just-published package therefore dies on install with
`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` (lockfile replay) or
`ERR_PNPM_NO_MATURE_MATCHING_VERSION` (a fresh resolution). This is the gate
working as designed, not a bug in the tool, and the fix is time: the entry
passes once two days have gone by since the publish.

The two days come from this repo's `minimumReleaseAge: 2880`. pnpm's own
default is one day (1440 minutes), so a workspace that does not set the key
still has a gate; it is just shorter.

pnpm 11 also has a strict switch. This repo leaves `minimumReleaseAgeStrict`
unset, which means that when a fresh resolution finds nothing old enough,
pnpm may write `minimumReleaseAgeExclude` entries into
`pnpm-workspace.yaml` and carry on instead of failing. That rewrite is how a
too-young version can slip in without an install error. ship-gate's E6 rule
refuses a non-empty exclude list, so CI does not accept what a loose local run
just blessed. `node scripts/dep-age-status.mjs` reports the exclude list it
finds, which is how you notice that rewrite happened.

Two traps make this look like a flake:

- **The local verdict is cached per machine.** A run says
  `✓ Lockfile passes supply-chain policies (verified 22h ago)` without asking
  the registry again, so a local green can sit on top of a CI red.
- **The bypass is easy and wrong.** `PNPM_CONFIG_MINIMUM_RELEASE_AGE=0` turns
  the gate off for that shell only. It hides the same check CI runs, so the
  red just moves to the pipeline. A `minimumReleaseAgeExclude` list does the
  same per package, and ship-gate's E6 rule refuses it outright.

Ask the registry instead of guessing:

    node scripts/dep-age-status.mjs                 # lists too-young entries + the moment they clear
    node scripts/dep-age-status.mjs --json          # same answer, machine readable
    node scripts/dep-age-status.mjs --parse-only    # no network: just count lockfile entries
    node scripts/dep-age-status.mjs --lockfile=<p> --now=<iso>   # check an old lockfile at a past time

`--parse-only` answers nothing about the age gate; its exit 0 only means the
lockfile parsed. Never treat that as a CI green.

Exit 0 from a normal run means the lockfile passes (what CI will see). Exit 1
means it lists blocking entries and, when they are merely young, `clearsAt`.
The workspace sets `minimumReleaseAgeIgnoreMissingTime: false`, so an entry
with no publish time also counts as blocked and lands in exit 1 — and waiting
for `clearsAt` does not clear it, which the report says separately
(`blockedByMissingTime`). Exit 2 means the registry lookup itself failed, so
the answer is unknown rather than green. Wait for `clearsAt` when everything
blocking is merely young, or pick a dependency version that has already aged;
never turn the gate off to get a green.

Registry manifest check (versions / dist-tags.latest / access / repository):

    npm view @anysearch-cli/cli@0.0.3 --json | jq '{version,license,repository}'

## Dependency updates (dependabot)

`.github/dependabot.yml` has both channels: `github-actions` and `npm`. The npm
side has exactly one entry, at `/`: dependabot looks for a lockfile in the
directory it is given, and the root `pnpm-lock.yaml` covers every workspace
importer. A per-package entry has no lockfile of its own, so it reports "no
lockfile" and opens nothing. `scripts/test/dependabot-coverage.test.mjs` pins
both facts: the npm entry stays at the root, and every package is an importer
in the lockfile. The entry is weekly, groups minor/patch into one PR, keeps at
most two PRs open, and uses `versioning-strategy: lockfile-only` so the
`save-exact` pins in `package.json` are never rewritten. Its
`cooldown.default-days: 3` sits one day above `minimumReleaseAge` (2 days), so
a PR that arrives is already installable instead of stalling on the age gate.
Majors open one at a time for a human to read.

A dependabot lockfile PR is not trusted because it is a bot: it must pass
`pnpm gate` like any other change. If a lockfile PR is broken, close the
channel for that ecosystem and keep the age gate; do not merge a red lockfile
to keep the bot quiet.

`pnpm-workspace.yaml` also pins two supply-chain policies. `blockExoticSubdeps:
true` is pnpm 11's default, written out so a future default change cannot
silently let `file:`/`git+`/`tarball:` subdependencies in. `trustPolicy:
no-downgrade` rejects a version that drops provenance/trusted-publisher
evidence that an earlier version of the same package had. Two historical
entries are excluded by exact version
(`trustPolicyExclude`): `chokidar@4.0.3` and `undici-types@6.21.0`. Both are
older releases with no attestation while a sibling release has one; replacing
them is a dependency-upgrade ticket, not a policy change. New versions of
either package are checked again.
