// The plain-node corpus checks (scripts/golden-shape.mjs) mirror vocabularies
// this package declares. The gate used to compare them by reading both files as
// text: a quote or layout change red it with no behaviour change, and it could
// only see the shapes it parsed. Compare the values instead — one import, one
// sorted comparison, layout-independent — and let the failure name the
// vocabulary that drifted. Order carries no meaning here (both sides are
// membership lists) so the comparison sorts.
import { readFileSync } from "node:fs";
import * as shape from "../../../scripts/golden-shape.mjs";
import { GOLDEN_FILE, isLiveScope as isLiveScopeInStore } from "../src/eval/corpus-files";
import {
  DOCS_GOLDEN_COVERAGE_SCHEMA,
  DOCS_GOLDEN_DIMENSION_VALUES,
  DOCS_GOLDEN_INTENTS,
  DOCS_GOLDEN_PROVENANCE_TYPES,
  DOCS_GOLDEN_SCHEMA,
  DOCS_GOLDEN_STABILITY_CLASSES,
  DOCS_GOLDEN_TOLERATED_SEGMENTS,
  GOLDEN_SCOPE_VALUES,
} from "../src/eval/docs-golden";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const list = (values: readonly string[]): string => JSON.stringify([...values].sort());

const table = (values: Record<string, readonly string[]>): string =>
  JSON.stringify(
    Object.keys(values)
      .sort()
      .map((key) => [key, [...values[key]].sort()]),
  );

// scripts/badcase-backfill.mjs loads docs-golden.ts with plain node, so only
// `import type` is safe there: a runtime import would need a file extension this
// module does not carry.
const docsGoldenSource = readFileSync(new URL("../src/eval/docs-golden.ts", import.meta.url), "utf8");
const runtimeImports = [...docsGoldenSource.matchAll(/^\s*import\s+(?!type\b)[^;]*;/gm)].map((m) => m[0].trim());
assert(runtimeImports.length === 0, "docs-golden.ts must keep only type-only imports, found: " + runtimeImports.join(" "));

// corpus-files.ts exists so the subpath export reaches the file name and the
// scope predicates without the package root. A runtime import here would pull
// the validator into every reader (the kernel stub executor, the looks ledger);
// the type-only import stays.
const corpusFilesSource = readFileSync(new URL("../src/eval/corpus-files.ts", import.meta.url), "utf8");
const corpusRuntimeImports = [...corpusFilesSource.matchAll(/^\s*import\s+(?!type\b)[^;]*;/gm)].map((m) => m[0].trim());
assert(corpusRuntimeImports.length === 0, "corpus-files.ts must keep only type-only imports, found: " + corpusRuntimeImports.join(" "));

assert(
  shape.GOLDEN_FILE === GOLDEN_FILE,
  "GOLDEN_FILE mirror drifted: golden-shape.mjs has " + shape.GOLDEN_FILE + ", corpus-files.ts has " + GOLDEN_FILE,
);
assert(shape.GOLDEN_SCHEMA === DOCS_GOLDEN_SCHEMA, "schema literal mirror drifted");
// The gate's live-scope answer has to match the store's for every value the
// vocabulary holds: the kinds check below only sees "is a function", which
// would accept a `scope === "stub"` implementation and quietly move the rows
// ship-gate calls live.
for (const scope of shape.GOLDEN_SCOPE_VALUES) {
  assert(
    shape.isLiveScope(scope) === isLiveScopeInStore(scope),
    "isLiveScope disagrees with corpus-files.ts for scope " + scope,
  );
}
// The coverage schema has no reader on this side: the backfill imports it to build
// fixtures and ship-gate never checks a manifest, so only this comparison keeps
// the two literals from drifting apart.
assert(
  shape.GOLDEN_COVERAGE_SCHEMA === DOCS_GOLDEN_COVERAGE_SCHEMA,
  "coverage schema mirror drifted: golden-shape.mjs has " + shape.GOLDEN_COVERAGE_SCHEMA + ", docs-golden.ts has " + DOCS_GOLDEN_COVERAGE_SCHEMA,
);
assert(list(shape.GOLDEN_SCOPE_VALUES) === list(GOLDEN_SCOPE_VALUES), "scope vocabulary mirror drifted");
assert(
  list(shape.GOLDEN_STABILITY_CLASSES) === list(DOCS_GOLDEN_STABILITY_CLASSES),
  "stability_class vocabulary mirror drifted",
);
assert(
  list(shape.GOLDEN_TOLERATED_SEGMENTS) === list(DOCS_GOLDEN_TOLERATED_SEGMENTS),
  "tolerate vocabulary mirror drifted",
);
assert(
  table(shape.GOLDEN_DIMENSION_VALUES) === table(DOCS_GOLDEN_DIMENSION_VALUES),
  "dimension vocabulary mirror drifted",
);
// DOCS_GOLDEN_INTENTS is a second list beside the dimension table; the
// validator judges entry.intent against it, so it gets its own comparison.
assert(
  list(shape.GOLDEN_DIMENSION_VALUES.intent) === list(DOCS_GOLDEN_INTENTS),
  "intent vocabulary mirror drifted",
);
assert(
  list(shape.GOLDEN_PROVENANCE_TYPES) === list(DOCS_GOLDEN_PROVENANCE_TYPES),
  "provenance.type vocabulary mirror drifted: golden-shape.mjs has " +
    list(shape.GOLDEN_PROVENANCE_TYPES) + ", docs-golden.ts has " + list(DOCS_GOLDEN_PROVENANCE_TYPES),
);

// scripts/golden-shape.d.mts is a hand-written second copy of these types, so it
// is read here instead of trusted: every export has to be declared, nothing may
// be declared that the module does not export, and the declared type has to be
// the kind the value actually is. An export added, dropped or reshaped in the
// .mjs without the declaration following fails this test.
const dtsLines = readFileSync(new URL("../../../scripts/golden-shape.d.mts", import.meta.url), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.startsWith("export declare "));
const declaredExport = (name: string, kind: string): string | undefined => {
  if (kind === "function") return "export declare function " + name + "(";
  if (kind === "string") return "export declare const " + name + ": string;";
  if (kind === "string[]") return "export declare const " + name + ": readonly string[];";
  if (kind === "object") return "export declare const " + name + ": Record<string, readonly string[]>;";
  return undefined;
};
const kindOf = (value: unknown): string => {
  if (typeof value === "function") return "function";
  if (Array.isArray(value)) return value.every((v) => typeof v === "string") ? "string[]" : "array";
  return typeof value;
};
assert(
  dtsLines.length === Object.keys(shape).length,
  "golden-shape.d.mts declares " + dtsLines.length + " exports, golden-shape.mjs has " + Object.keys(shape).length,
);
for (const [name, value] of Object.entries(shape)) {
  const kind = kindOf(value);
  const declared = declaredExport(name, kind);
  assert(typeof declared === "string", "no declaration text pinned for a " + kind + " export — extend declaredExport (" + name + ")");
  const wanted = declared as string;
  const found = kind === "function" ? dtsLines.some((line) => line.startsWith(wanted)) : dtsLines.includes(wanted);
  assert(found, "golden-shape.d.mts does not declare " + name + " as " + wanted);
}
