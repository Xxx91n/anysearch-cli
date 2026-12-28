# Evaluation Evidence Rules

Rules for recording and storing evaluation evidence under `docs/eval/`. This rule doc lives under `docs/agents/` (which is covered by `isDocumentation` in `scripts/preflight-plan.mjs`) rather than inside `docs/eval/` — do not add a README file inside `docs/eval/` (#665).

## Location and naming

- Store evaluation evidence in `docs/eval/`, one file per batch of evidence, named `<topic>-<YYYY-MM-DD>.md`.
- Once an evidence card lands, do not rewrite its evidence (fixing typos or broken pointers is fine).

## Five-block Markdown card template

Every evidence card starts with a one-line header stating which ticket, which entry families, and where the raw text came from, followed by five sections:

1. `## Trigger`
2. `## Method` — date, endpoint, exact request body (or the exact local command for local probes), with no keys or secrets
3. `## Raw …` — verbatim raw output or text
4. `## Evidence table`
5. `## Scope`

## Raw JSON snapshots

Keep each raw JSON snapshot under its own filename right beside its Markdown card in `docs/eval/`.

## Never use `.scratch/`

Never store evidence files or provenance targets under `.scratch/`. The corpus validator rejects any `provenance.ref` pointing there because a clean checkout cannot resolve it.

## Standing exceptions

The following files in `docs/eval/` sit outside the five-block card shape. How-to notes document how to produce or read evidence; they are not evidence cards.

- `docs/eval/fact-coverage.md` — how-to note
- `docs/eval/request-timeout-budget.md` — how-to note
- `docs/eval/mcp-process-measurement.md` — how-to note
- `docs/eval/quarantine-audit-2026-09-12.md` — audit record
