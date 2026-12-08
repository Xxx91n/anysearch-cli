# Managing Agent Skills (`ans skill`)

`ans skill` copies skill directories from a local Git checkout into AnySearch's own managed folder (`skills/synced/`), validates their `SKILL.md` files, and tracks their source commit in `installed.json`.

It is a local folder manager with manifest tracking and validation — **not** a package manager, **not** a code runner, and **not** a host auto-installer.

## Commands and Scopes

```bash
# User scope (default): ~/.ans/skills/synced/
ans skill install /path/to/checkout/apps/plugin/skills/ans
ans skill validate              # validate all installed skills; optionally pass <name>
ans skill list
ans skill uninstall ans

# Project scope: <project>/.ans/skills/synced/
ans skill install /path/to/checkout/apps/plugin/skills/ans --project
ans skill validate --project
ans skill list --project
ans skill uninstall ans --project
```

Scope flags:

- Default (or `--user`): manages `~/.ans/skills/synced/` and `~/.ans/skills/synced/installed.json`.
- `--project`: manages `<project>/.ans/skills/synced/` and `<project>/.ans/skills/synced/installed.json`.
- Passing both `--project` and `--user` is a usage error (exit `2`).

Locking, manifest reconciliation, and cleanup live in `apps/cli/src/skill-store.ts`.

## Storage Layout (`skills/synced/` and `installed.json`)

- Managed skills live inside `skills/synced/<name>/`. Sibling directories directly under `skills/` are treated as user-authored and are never removed by `ans skill uninstall`.
- `install <source>` requires `<source>` to be a directory inside a local Git checkout containing a `SKILL.md`. It copies the entire directory into `skills/synced/<name>/` (using the `name` declared in frontmatter, regardless of the source folder's name) and records the source path, Git HEAD commit, optional tag, and dirty-tree flag in `installed.json`. Checkout the exact commit or tag you want before installing.
- `uninstall <name>` deletes only the directory recorded in `installed.json` and removes its manifest entry.
- `list` reads `installed.json`, reconciles leftover residue when no writer holds the lock, and prints any manifest warnings to stderr.

## Validation Rules

`ans skill install` and `ans skill validate` enforce the [Agent Skills specification](https://agentskills.io/specification) checks adopted by this repository, plus house safety rules:

- `SKILL.md` frontmatter must be a valid YAML mapping.
- `name`: 1 to 64 lowercase ASCII letters, digits, or single hyphens, and not a reserved Windows device name.
- `description`: 1 to 1024 characters.
- Markdown body: under 500 lines.
- **Directory name match**: `install` accepts any source folder name (cloned repositories often have different folder names) and installs under the frontmatter `name`. `ans skill validate` and `node scripts/check-skills.mjs` (which checks every `SKILL.md` in this repo) require the frontmatter `name` to match its directory name.
- **Trigger guidance note**: if `description` never states when to use the skill, `install`, `validate`, and `check-skills.mjs` do **not** reject it — they print a `note:` line and continue.

## Installed Does Not Mean Active

`ans skill` commands never edit any domain TOML file. Keeping storage and runtime separate avoids surprises:

- **`skills/synced/` is AnySearch's own directory**: nothing placed there is copied into any external agent's skill directory, and no external agent reads `skills/synced/` automatically.
- **`PiAgentRuntime` does not auto-load skills**: AnySearch's internal agent runtime (`PiAgentRuntime`) starts with `noSkills: true` and never reads `skills/synced/`.
- **What `[skills].active` does**: in a domain TOML, `[skills].active` is a list of runtime skill keys (shipped domains list tags such as `search`, `doctor`, or `research`). It is **not** an auto-loader for `skills/synced/` directories.
- **What `[skills.toolRequires]` does**: an optional skill-to-tool filter enforced by `filterAgentTools`, which keeps `hooks.toolWhitelist` intersected with the union of `toolRequires[active]` plus `{search}`. No shipped domain declares `toolRequires`. When `toolRequires` is omitted, `hooks.toolWhitelist` alone filters tools and `[skills].active` does not change runtime behavior.
- **Using `[skills].active` to gate runtime tools**: declare both `[skills].active` and `[skills.toolRequires]` in the domain TOML. That controls which tools the runtime offers; it still does not make any agent read `skills/synced/`.

## Using an Installed Skill in an External Agent

To make an external agent use a skill you installed with `ans skill`, copy **that skill's own folder** — the whole folder (including scripts or references alongside `SKILL.md`), not just `SKILL.md`, and not the parent `skills/synced/` directory — to the location named in that agent's official documentation. `ans skill` does not perform that copy for you.

## `ans skill` vs. `ans host`

These two commands serve different purposes and do not overlap:

- **`ans skill`** manages third-party or custom skill directories you choose to sync under `skills/synced/`.
- **`ans host connect`** writes AnySearch's own host integration (MCP server entries, host hooks, or — for instruction-only hosts such as WindSurf and Kiro — a single read-only `SKILL.md` that teaches the host how to call the `ans` CLI).

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Subcommand succeeded. |
| `1` | Validation, filesystem, or manifest failure. |
| `2` | Usage error (unknown subcommand or option, wrong argument count, or conflicting scope flags). |

## Related Docs

- [domains.md](domains.md) — domain TOML lookup chain, filtering, and abstain rules.
- [ans-layout.md](ans-layout.md) — `~/.ans` and `<project>/.ans` directory layout.
- Host integration guides: [claude-integration.md](claude-integration.md), [codex-integration.md](codex-integration.md), [codebuddy-integration.md](codebuddy-integration.md), [antigravity-integration.md](antigravity-integration.md), [deepseek-harness-integration.md](deepseek-harness-integration.md).
