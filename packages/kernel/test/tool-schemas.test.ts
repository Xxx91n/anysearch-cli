import { strict as assert } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import {
  KernelJsonSchemas
} from "../src/tool-json-schemas";
// KernelJsonSchemas is Record<string, JsonSchema-ish>; the declared value type stays {} for
// wire-purity in the bridge. Tests need property access — alias once to a loose shape (noise fix).
const KS = (KernelJsonSchemas) as unknown as Record<string, {
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, {
    minLength?: number;
    maxLength?: number;
    maxItems?: number;
    pattern?: string;
    description?: string;
    anyOf?: Array<{ const: string }>;
    items?: { maxLength?: number; pattern?: string };
  }>;
}>;
import {
  AnsChatInput,
  KernelToolDescriptions,
  KernelToolSchemas,
  QueryKnowledgeInput,
  RecallMemoryInput,
  ResearchWebInput,
  SearchWebInput,
} from "../src/tool-schemas";

// 1b. The schema leaf must not import the store barrel: dsh-plugin bundles
// tool-json-schemas with esbuild and no runtime deps, so a barrel import would
// drag better-sqlite3 into that bundle even though it compiles and tests fine.
for (const name of ["tool-schemas.ts", "tool-json-schemas.ts"]) {
  const source = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  const storeSpecs = [...source.matchAll(/from\s+["'](@anysearch-cli\/store(?:\/[^"']*)?)["']/g)].map((m) => m[1]);
  for (const spec of storeSpecs) {
    assert.equal(spec, "@anysearch-cli/store/limits", `${name} may only import the native-free store subpath, not ${spec}`);
  }
}

// 1. Registry shape: exactly the 5 ans_* tool names.
assert.deepEqual(
  Object.keys(KernelToolSchemas).sort(),
  ["ans_chat", "query_knowledge", "recall_memory", "research_web", "search_web"],
);
assert.deepEqual(
  Object.keys(KS).sort(),
  ["ans_chat", "query_knowledge", "recall_memory", "research_web", "search_web"],
);

// 2. Structural mirror check (D3 single-source): kernel JSON schemas are
// *derived* from TypeBox, not hand-written in parallel.
for (const name of Object.keys(KernelToolSchemas) as Array<keyof typeof KernelToolSchemas>) {
  const derivedFromTypeBox = JSON.parse(JSON.stringify(KernelToolSchemas[name]));
  assert.deepEqual(
    KS[name],
    derivedFromTypeBox,
    `KS.${name} must equal JSON round-trip of KernelToolSchemas.${name}`,
  );
}

// 3. Required markers (AJV-enforced business validation).
assert.ok(KS.search_web.required?.includes("query"));
assert.ok(KS.research_web.required?.includes("question"));
assert.ok(KS.recall_memory.required?.includes("query"));
assert.ok(KS.query_knowledge.required?.includes("query"));
// #260: ans_chat's message is no longer unconditionally required. The
// operation=consolidate branch reads stored materials and takes no message, so
// AJV cannot require it; the handler still rejects a chat call without one.
assert.ok(
  !KS.ans_chat.required?.includes("message"),
  "ans_chat: message is not an unconditional wire requirement (consolidate takes none)",
);

// 4. Keyword signatures — minLength on required strings.
assert.equal(KS.search_web.properties?.query?.minLength, 1);
assert.equal(KS.research_web.properties?.question?.minLength, 1);
assert.equal(KS.recall_memory.properties?.query?.minLength, 1);
// #731: the project allowlist's bounds are visible to the model up front instead
// of discovered by hitting the runtime refusal.
assert.equal(KS.recall_memory.properties?.projectPaths?.maxItems, 10);
assert.equal(KS.recall_memory.properties?.projectPaths?.items?.maxLength, 1024);
assert.equal(
  KS.recall_memory.properties?.projectPaths?.items?.pattern,
  "\\S",
  "a whitespace-only project path is refused at the wire, not silently trimmed into no scope",
);
assert.equal(
  Value.Check(RecallMemoryInput, { query: "q", projectPaths: ["/a", "/a"] }),
  true,
  "duplicate paths are merged downstream, not refused at the wire",
);
assert.equal(
  Value.Check(RecallMemoryInput, { query: "q", projectPaths: ["   "] }),
  false,
  "a whitespace-only path is refused at the wire",
);
assert.match(
  KS.recall_memory.properties?.projectPaths?.description ?? "",
  /\[recall\]\.projects/,
  "the schema names the user-level list it is bounded by",
);
assert.doesNotMatch(
  KS.recall_memory.properties?.projectPaths?.description ?? "",
  /~\/\.ans\/config\.toml/,
  "the copy names the section, never one layout's file path",
);
assert.doesNotMatch(
  KernelToolDescriptions.recall_memory,
  /~\/\.ans\/config\.toml/,
  "the tool copy names the section, never one layout's file path",
);
assert.equal(KS.query_knowledge.properties?.query?.minLength, 1);
assert.equal(KS.ans_chat.properties?.message?.minLength, 1);

// 4b. #132 explicit session handle: optional. The wire schema stays permissive
// on purpose — a malformed handle must fail open in the handler (no memory,
// call still answers), so apps/mcp enforces the 1..128 visible-ASCII rule at
// the DB-key boundary instead of AJV rejecting the call here.
assert.ok(
  !KS.ans_chat.required?.includes("sessionId"),
  "ans_chat: sessionId is optional (omitting it means single-shot)",
);
assert.equal(KS.ans_chat.properties?.sessionId?.minLength, undefined);
assert.equal(KS.ans_chat.properties?.sessionId?.maxLength, undefined);
assert.equal(KS.ans_chat.properties?.sessionId?.pattern, undefined);
assert.equal(Value.Check(AnsChatInput, { message: "m", sessionId: "abc-123" }), true,
  "ans_chat accepts a valid session handle");
assert.equal(Value.Check(AnsChatInput, { message: "m", sessionId: "bad handle" }), true,
  "ans_chat passes a malformed handle through (fail-open contract)");
assert.equal(Value.Check(AnsChatInput, { message: "m", sessionId: "x".repeat(129) }), true,
  "ans_chat passes an over-long handle through (fail-open contract)");
assert.equal(Value.Check(AnsChatInput, { message: "m", sessionId: "" }), true,
  "ans_chat passes an empty handle through (fail-open contract)");
assert.equal(Value.Check(AnsChatInput, { message: "m", sessionId: 42 }), false,
  "ans_chat rejects a non-string session handle");

// 5. Enum-as-anyOf — research_web.depth has brief/standard/deep.
const depthEnum = KS.research_web.properties?.depth;
assert.ok(depthEnum?.anyOf);
assert.deepEqual(
  depthEnum.anyOf.map((x: { const: string }) => x.const).sort(),
  ["brief", "deep", "standard"],
);

// 6. Closed-object: additionalProperties: false on every tool (wire-level strict
// shape — AJV will reject unknown fields; matches envelope).
for (const name of Object.keys(KS) as Array<keyof typeof KS>) {
  assert.equal(KS[name].additionalProperties, false, `${name}.additionalProperties`);
}

// 7. Plain JSON: no TypeBox symbol tags survive the bridge.
assert.ok(!Object.getOwnPropertySymbols(KS.search_web).length);

// 8. Type surface truth (TypeBox source still governs TS types).
const sw: typeof SearchWebInput.static = { query: "x", mode: "fast" };
const rw: typeof ResearchWebInput.static = { question: "q", depth: "deep" };
const rm: typeof RecallMemoryInput.static = { query: "q", limit: 5 };
const qk: typeof QueryKnowledgeInput.static = { query: "q" };
const ac: typeof AnsChatInput.static = { message: "m" };
const acThreaded: typeof AnsChatInput.static = { message: "m", sessionId: "abc-123" };
assert.equal(sw.mode, "fast");
assert.equal(rw.depth, "deep");
assert.equal(rm.limit, 5);
assert.equal(qk.query, "q");
assert.equal(ac.message, "m");
assert.equal(acThreaded.sessionId, "abc-123");

// 8b. #611: a negative rowid is a domain answer (knowledge_row), not a wire
// validation error, so the handler — not AJV — draws the material-row line.
assert.equal(
  Value.Check(RecallMemoryInput, { query: "q", expand: { rowid: -1 } }),
  true,
  "expand passes a negative rowid through to the handler",
);
assert.equal(
  Value.Check(RecallMemoryInput, { query: "q", expand: { rowid: 3, sectionId: [1, 2], offset: 10, limitChars: 500 } }),
  true,
  "expand accepts a positive rowid with sections and paging args",
);

// 9.: maxResults contract rejection — the key is not
// in the schema and additionalProperties:false makes the check hard-fail.
// Exposing it is a feature decision; this assert is the CI counterpart so a
// schema-entropy regression cannot silently reopen the surface.
assert.equal(Value.Check(SearchWebInput, { query: "x" }), true, "search_web accepts minimal input");
assert.equal(
  Value.Check(SearchWebInput, { query: "x", maxResults: 5 }),
  false,
  "search_web rejects maxResults key (additionalProperties:false)",
);

// 10. / ⑤: Static inference must equal the declared
// aliases — naming consistency between the schema and its TS surface is
// enforced at the tsc level (mutual assignability, both directions).
type StaticEq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _searchWebStaticEq: StaticEq<typeof SearchWebInput.static, SearchWebInput> = true;
const _researchWebStaticEq: StaticEq<typeof ResearchWebInput.static, ResearchWebInput> = true;
void _searchWebStaticEq;
void _researchWebStaticEq;

// 11. #212: model-facing verticalDomain examples must be real upstream domain
// ids. Upstream `get_sub_domains` is the live authority; the set below is the
// dated snapshot in docs/vertical-domains.md (17 top-level values). The invalid
// `it_tech` example is pinned out of every model-facing string, and each `e.g.`
// id must come from that snapshot.
const VERTICAL_DOMAIN_SNAPSHOT = new Set([
  "academic", "agriculture", "business", "code", "energy", "environment",
  "film", "finance", "gaming", "general", "health", "ip", "legal", "resource",
  "cybersecurity", "social_media", "travel",
]);
const modelFacingCopy = JSON.stringify({ KernelJsonSchemas, KernelToolDescriptions });
assert.ok(
  !modelFacingCopy.includes("it_tech"),
  "model-facing copy does not advertise the invalid upstream domain id it_tech",
);
for (const name of ["search_web", "research_web"] as const) {
  const description = String(KS[name].properties?.verticalDomain?.description ?? "");
  assert.ok(description.length > 0, `${name}.verticalDomain keeps a model-facing description`);
  const examples = [...description.matchAll(/e\.g\.\s*([^)]+)/g)]
    .flatMap((m) => m[1].split(",").map((id) => id.trim()).filter(Boolean));
  assert.ok(examples.length > 0, `${name}.verticalDomain names at least one real upstream example id`);
  for (const id of examples) {
    assert.ok(
      VERTICAL_DOMAIN_SNAPSHOT.has(id),
      `${name}.verticalDomain example "${id}" is a real upstream domain id (docs/vertical-domains.md snapshot)`,
    );
  }
  assert.ok(
    !examples.includes("general.realtime"),
    `${name}.verticalDomain e.g. list does not advertise general.realtime`,
  );
  assert.ok(
    !examples.includes("it_tech"),
    `${name}.verticalDomain e.g. list does not advertise it_tech`,
  );
  const subDescription = String(KS[name].properties?.verticalSubDomain?.description ?? "");
  assert.ok(subDescription.length > 0, `${name}.verticalSubDomain keeps a model-facing description`);
  assert.ok(
    subDescription.includes("general.realtime"),
    `${name}.verticalSubDomain describes the general.realtime direct route`,
  );
}

console.log("tool-schemas: structural asserts OK (incl. #212 model-facing vertical examples)");
