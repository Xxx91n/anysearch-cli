// Domain Schema: typed Active Domain TOML model.
// Deep-merge semantics transplanted from cc-persona (persona.rs):
// [settings] = recursive deep-merge (object keys逐键递归, scalars/arrays replaced)
// [prompts], [skills], [sources], [rag], [hooks] = entire section replace
// ref: atomcode-cc-persona-toml research,.

import { canonicalHostnames, FUSION_REGISTRY } from "@anysearch-cli/retriever";

export interface DomainSchema {
  name: string;
  description?: string;
  base?: string; // inheritance chain, null = root
  settings: Record<string, unknown>;
  prompts: PromptEntry[];
  skills: { active: string[]; toolRequires?: Record<string, string[]> };
  sources: { enabled: string[]; weights?: Record<string, number>; urlAllowlist?: string[]; urlDenylist?: string[]; vertical?: { domain: string; sub_domain?: string } };
  rag: { adapter: string; config?: Record<string, unknown> };
  hooks: { toolWhitelist: string[] };
  compaction?: CompactionConfig;
  // #996: the two search caps every chat turn honors (`ans chat` and MCP
  // `ans_chat` share the agent loop). Both are optional and fall back to
  // today's 12 / 2, so an empty section is the same run as no section.
  research?: ResearchConfig;
  // #187: optional budget declaration. Absent section = no budget row =
  // unmetered (pass). Within a declared section, an absent cap means "no cap"
  // for that dimension — only an explicit 0 closes the dimension completely.
  budget?: BudgetConfig;
  // #277: declared cross-script entity mappings. The operator writes down
  // "these two names are one object" and it takes effect at once, with no model
  // call and nothing to review. This is the ticket's 显式映射表.
  entityAliases?: EntityAliasConfig;
}

/**
 * #277: `[entityAliases]` — a table of name lists that mean the same object.
 *
 * Example: `[entityAliases]` then `acme = ["Acme", "Acme Inc", "甲公司"]`.
 * Every name on one list resolves to one entity. The shape is a plain table of
 * arrays on purpose: the only thing an operator says here is "these names are
 * one object", and per-pair metadata would be configuration nobody reads. Why
 * each pair exists is answered by the log row written when it is applied.
 */
export type EntityAliasConfig = Record<string, string[]>;

// #187: output-side static reserve default, measured against 43 real runs
// (output p95=9,309 / max=9,600). Re-measure when the per-call maxTokens grows
// to roughly 1.5x the calibration maxTokens (8192), per the prototype's
// R≈1.5× retest trigger.
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 12288;

// #187: [budget] TOML section. Caps are optional and independent; a missing
// field is "no cap" (the ledger row stores an unlimited sentinel), while an
// explicit 0 rejects every reserve. The output reserve is a runtime planning
// knob (consumed by the token-reserve ticket), not a ledger column, so it can
// override the code default without changing persisted caps.
export interface BudgetConfig {
  tokenCap?: number;
  usdCap?: number;
  callCap?: number;
  outputReserveTokens?: number;
}

// #187: single resolution point for the token-reserve ticket (#188): the
// TOML override wins; an absent section or field falls back to the measured
// constant. Keeping this here prevents the runtime from re-implementing `??`.
export function resolveOutputReserveTokens(budget?: BudgetConfig): number {
  return budget?.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
}

export interface PromptEntry {
  name: string;
  content: string;
}

// #493: upper bound of the bounded re-search (补搜) the sufficiency check may run
// in one turn. Design: default 1, at most 3 via [compaction].sufficiencyMaxRerounds
// — the loop had no clamp, so a TOML typo could bill an unbounded number of
// searches. One constant shared by validate() and the evaluator's backstop.
export const MAX_SUFFICIENCY_REROUNDS = 3;

// #493: one predicate for "this value may drive the reround loop". validate()
// uses it to fail a domain load; the evaluator uses it as its own backstop.
export function isValidSufficiencyRerounds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SUFFICIENCY_REROUNDS;
}

// #493: the keys [compaction] accepts. Exported because the release-gate script
// restates them (no TS dependency there); the sync test compares both lists.
export const COMPACTION_CONFIG_KEYS = ["model", "lowWatermark", "reuseCap", "sufficiencyMaxRerounds"];

// compaction config for independent summary model.
// threshold injection — lowWatermark + reuseCap optional, defaults hard-pinned.
// lowWatermark: absolute token count (>= 50000) OR {fraction: number} in (0,1) of model window.
// reuseCap: consecutive REUSE cap before forcing COMPRESS.
// sufficiencyMaxRerounds: how many bounded re-searches the sufficiency check runs
// in one turn (#493). 0 turns it off; absent = 1.
export interface CompactionConfig {
  model?: string; // summary model id (default: cheap model e.g. deepseek-v4-fast)
  lowWatermark?: number | { fraction: number };
  reuseCap?: number;
  sufficiencyMaxRerounds?: number;
}

// #996: `[research]` — the two search caps a chat turn enforces (`ans chat` and
// MCP `ans_chat` share the agent loop): `maxSearches` is the call cap,
// `maxNoNewStreak` is how many no-new-result rounds in a row it tolerates. Both
// are optional, so an empty section is legal and means "both at their default".
// Neither number arms anything on its own.
//
// The bounds are the one declaration; the key list is derived from them, because
// two parallel lists drift and the keys are nothing but the bounds' names.
// scripts/validate-domains.mjs restates the bounds (no TS dependency there) and
// the sync test drives both sides over the same TOML. 50 searches is the ceiling
// because every search bills a provider call; 10 empty rounds is the ceiling
// because each one already means the model is re-asking the same evidence.
export const RESEARCH_LIMITS = {
  maxSearches: { min: 1, max: 50 },
  maxNoNewStreak: { min: 1, max: 10 },
} as const;

export const RESEARCH_CONFIG_KEYS: readonly string[] = Object.keys(RESEARCH_LIMITS);

export interface ResearchConfig {
  maxSearches?: number;
  maxNoNewStreak?: number;
}

// Raw TOML shape (before resolution/inheritance)
export interface RawDomain {
  name?: string;
  description?: string;
  base?: string;
  settings?: Record<string, unknown>;
  prompts?: PromptEntry[];
  skills?: { active?: string[]; toolRequires?: Record<string, string[]> };
  sources?: { enabled?: string[]; weights?: Record<string, number>; urlAllowlist?: string[]; urlDenylist?: string[]; vertical?: { domain: string; sub_domain?: string } };
  rag?: { adapter?: string; config?: Record<string, unknown> };
  hooks?: { toolWhitelist?: string[] };
  compaction?: CompactionConfig;
  budget?: BudgetConfig;
  entityAliases?: EntityAliasConfig;
  research?: ResearchConfig;
}

// Deep-merge two values. Objects merge recursively; everything else replaces.
function deepMerge<T>(base: T, override: T): T {
  if (
    base !== null &&
    override !== null &&
    typeof base === "object" &&
    typeof override === "object" &&
    !Array.isArray(base) &&
    !Array.isArray(override)
  ) {
    const result: Record<string, unknown> = { ...base as Record<string, unknown> };
    for (const key of Object.keys(override as Record<string, unknown>)) {
      const b = (base as Record<string, unknown>)[key];
      const o = (override as Record<string, unknown>)[key];
      if (b !== undefined) {
        result[key] = deepMerge(b, o);
      } else {
        result[key] = o;
      }
    }
    return result as T;
  }
  return override;
}

// Resolve a chain: derived -> base (cc-persona resolve() order).
// Walks the base chain, collects all ancestors (cycle detection),
// reverses to base-first, then merges eachDerived onto the accumulated result.
export function resolve(
  derived: RawDomain,
  lookup: (name: string) => RawDomain | undefined,
): DomainSchema {
  // Collect chain
  const chain: RawDomain[] = [derived];
  const visited = new Set<string>();
  let current: RawDomain | undefined = derived;
  while (current.base) {
    if (visited.has(current.base)) {
      throw new Error("Domain schema: Circular inheritance detected: " + current.base);
    }
    visited.add(current.base);
    const parent = lookup(current.base);
    if (!parent) {
      throw new Error("Domain schema: Base domain not found: " + current.base);
    }
    chain.push(parent);
    current = parent;
  }

  // Reverse: base first
  chain.reverse();

  // Merge settings recursively, replace sections for the rest.
  let settings: Record<string, unknown> = {};
  let prompts: PromptEntry[] = [];
  let skillsActive: string[] = [];
  let skillsToolRequires: Record<string, string[]> | undefined;
  let sourcesEnabled: string[] = [];
  let sourcesWeights: Record<string, number> | undefined;
  let sourcesUrlAllowlist: string[] | undefined;
  let sourcesUrlDenylist: string[] | undefined;
  let sourcesVertical: { domain: string; sub_domain?: string } | undefined;
  let ragAdapter = "";
  let ragConfig: Record<string, unknown> | undefined;
  let hooksWhitelist: string[] = [];
  let compaction: CompactionConfig | undefined;
  let budget: BudgetConfig | undefined;
  // #996: whole-section replace like [compaction] / [budget] — a derived domain
  // that declares [research] restates the whole policy.
  let research: ResearchConfig | undefined;
  // #277: whole-section replace like [budget]. A derived domain that declares
  // [entityAliases] restates the full mapping — merging pairs field by field
  // would make "remove a pair" impossible to express.
  let entityAliases: EntityAliasConfig | undefined;
  let name = "";
  let description: string | undefined;

  for (const d of chain) {
    // settings: recursive deep-merge
    if (d.settings) {
      settings = deepMerge(settings, d.settings);
    }
    // sections: entire replace (if declared)
    if (d.prompts) prompts = d.prompts;
    if (d.skills?.active) skillsActive = d.skills.active;
    // Optional sections: `!== undefined`, not truthiness — `false` / `0` / `""`
    // is a malformed value, and dropping it read as "not set", so validate()
    // never got to name it. Carry the bad value through so it does.
    // skills.toolRequires — section-replace like active (per-chain override).
    if (d.skills?.toolRequires !== undefined) skillsToolRequires = d.skills.toolRequires;
    if (d.sources?.enabled) sourcesEnabled = d.sources.enabled;
    // sources.weights — section-replace semantics like enabled (per-chain override).
    if (d.sources?.weights !== undefined) sourcesWeights = d.sources.weights;
    if (d.sources?.urlAllowlist) sourcesUrlAllowlist = d.sources.urlAllowlist;
    if (d.sources?.urlDenylist) sourcesUrlDenylist = d.sources.urlDenylist;
    // sources.vertical — section-replace like the other
    // sources fields (a derived TOML restates the whole vertical declaration).
    if (d.sources?.vertical !== undefined) sourcesVertical = d.sources.vertical;
    if (d.rag?.adapter) { ragAdapter = d.rag.adapter; ragConfig = d.rag.config; }
    if (d.hooks?.toolWhitelist) hooksWhitelist = d.hooks.toolWhitelist;
    // Same rule for the closed sections: `compaction = 0`, `budget = false` is
    // a malformed section, and dropping it read as "not set", so validate()
    // never got to name it while the release-gate script rejected the same
    // file. Carry the bad value through instead.
    if (d.compaction !== undefined) compaction = d.compaction;
    // budget — whole-section replace like compaction: a derived domain that
    // declares [budget] restates the full policy. Omitted caps become "no cap",
    // so a partial child DOES replace (and can loosen) the parent's caps; this
    // is the explicit-restate contract used by [compaction], not a field merge.
    if (d.budget !== undefined) budget = d.budget;
    // Same `!== undefined` rule as the sections above: `research = 0` / `false` /
    // `[1,2]` is a malformed section, not "not written".
    if (d.research !== undefined) research = d.research;
    // entityAliases stays on truthiness: parseDomainToml does not copy it (the
    // #277 whitelist hole), so no TOML value reaches this line either way.
    if (d.entityAliases) entityAliases = d.entityAliases;
    if (d.name) name = d.name;
    if (d.description) description = d.description;
  }

  return {
    name,
    description,
    settings,
    prompts,
    skills: { active: skillsActive, ...(skillsToolRequires !== undefined ? { toolRequires: skillsToolRequires } : {}) },
    sources: { enabled: sourcesEnabled, ...(sourcesWeights !== undefined ? { weights: sourcesWeights } : {}), ...(sourcesUrlAllowlist ? { urlAllowlist: sourcesUrlAllowlist } : {}), ...(sourcesUrlDenylist ? { urlDenylist: sourcesUrlDenylist } : {}), ...(sourcesVertical !== undefined ? { vertical: sourcesVertical } : {}) },
    rag: { adapter: ragAdapter, config: ragConfig },
    hooks: { toolWhitelist: hooksWhitelist },
    compaction,
    budget,
    research,
    ...(entityAliases ? { entityAliases } : {}),
  };
}

// Hostnames only, validated and stored in canonical spelling, so matching and the
// policy hash never see two rules for `example.com.`/`example.com`.
function checkHostnameList(list: unknown, field: string): string[] {
  if (!Array.isArray(list)) throw new Error("Domain schema: sources." + field + " must be an array of hostnames");
  return canonicalHostnames(list, "Domain schema: sources." + field);
}

// #162/#167: single classifier for "the domain was found but its configuration is
// invalid". Callers use it to fail closed on a configured-but-broken domain
// while keeping the availability fallback for absent domains and IO faults.
// The "Domain schema:" marker is the fail-fast family raised by validate(),
// TOML parse (loadRawDomain wrapper), and inheritance (resolve) faults.
// Anchored at the start: an IO message that merely contains the text (e.g. in
// a file path) must stay on the availability fallback, not fail closed.
export function isDomainSchemaError(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("Domain schema:");
}

// #306: the other half of the same question — "the domain was not found at all
// on the resolution chain". Kept apart from isDomainSchemaError because the two
// need different answers at the entry points: a found-but-broken domain is
// always a fault, while an absent one is only a fault when the operator named
// it. `loadDomainByNameIn` is the one raiser; matching its message here keeps
// every caller from string-matching on its own.
export function isDomainNotFoundError(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("Domain not found:");
}

// Validate a resolved schema. Throws on invalid.

export function validate(schema: DomainSchema): void {
  if (!schema.name) throw new Error("Domain schema: name is required");
  if (!schema.rag.adapter) throw new Error("Domain schema: rag.adapter is required");
  if (!Array.isArray(schema.skills.active))
    throw new Error("Domain schema: skills.active must be an array");
  if (!Array.isArray(schema.sources.enabled))
    throw new Error("Domain schema: sources.enabled must be an array");
  // sources.weights — Record keyed by registered provider id; config errors
  // fail fast at load (provider runtime failures stay fail-open).
  const w = schema.sources.weights;
  if (w !== undefined) {
    if (typeof w !== "object" || w === null || Array.isArray(w))
      throw new Error("Domain schema: sources.weights must be a Record keyed by provider id");
    for (const [key, value] of Object.entries(w)) {
      if (!(key in FUSION_REGISTRY.weights.web))
        throw new Error("Domain schema: sources.weights unknown provider id " + JSON.stringify(key) + " (registered: " + Object.keys(FUSION_REGISTRY.weights.web).join(", ") + ")");
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
        throw new Error("Domain schema: sources.weights." + key + " must be a finite number > 0");
    }
  }
  // The lists are replaced by their canonical form here, at the one place every
  // load path runs, so allow and deny carry the same spelling the matcher
  // compares against.
  if (schema.sources.urlAllowlist !== undefined) schema.sources.urlAllowlist = checkHostnameList(schema.sources.urlAllowlist, "urlAllowlist");
  // deny channel — first-class, evaluated last, never merged into allow.
  if (schema.sources.urlDenylist !== undefined) schema.sources.urlDenylist = checkHostnameList(schema.sources.urlDenylist, "urlDenylist");
  // sources.vertical — shape check only. domain must be a
  // non-empty string; sub_domain when present must be a non-empty string. The
  // domain vocabulary itself stays upstream-owned (unknown values are NOT
  // rejected here — the provider isError + fail-first degrade handles them).
  // (draft): unknown keys inside sources.vertical are
  // fail-fast at load (aligned with the MCP schema rejection direction) — a
  // silently dropped key (e.g. a `params` subtable the TOML surface does not
  // carry) is exactly the malformed-silence class this rule exists to kill.
  const v = schema.sources.vertical;
  if (v !== undefined) {
    if (typeof v !== "object" || v === null || Array.isArray(v))
      throw new Error("Domain schema: sources.vertical must be a Record { domain, sub_domain? }");
    const unknownKeys = Object.keys(v as Record<string, unknown>).filter((k) => k !== "domain" && k !== "sub_domain");
    if (unknownKeys.length > 0)
      throw new Error("Domain schema: sources.vertical unknown key(s) " + unknownKeys.map((k) => JSON.stringify(k)).join(", ") + " — supported keys: domain, sub_domain (params live on query-level channels, not TOML)");
    if (typeof v.domain !== "string" || v.domain.trim().length === 0)
      throw new Error("Domain schema: sources.vertical.domain must be a non-empty string");
    if (v.sub_domain !== undefined && (typeof v.sub_domain !== "string" || v.sub_domain.trim().length === 0))
      throw new Error("Domain schema: sources.vertical.sub_domain must be a non-empty string when present");
  }
  if (!Array.isArray(schema.hooks.toolWhitelist))
    throw new Error("Domain schema: hooks.toolWhitelist must be an array");
  // skills.toolRequires — shape check: Record keyed by skill name, values are
  // tool-name arrays.
  // Design: the skill→tool mapping is declarative, not derived — pi-agent-core
  // Skill is a pure prompt carrier and carries no tool binding (#90).
  const tr = schema.skills.toolRequires;
  if (tr !== undefined) {
    if (typeof tr !== "object" || tr === null || Array.isArray(tr))
      throw new Error("Domain schema: skills.toolRequires must be a Record keyed by skill name");
    for (const [key, tools] of Object.entries(tr)) {
      if (key.trim().length === 0)
        throw new Error("Domain schema: skills.toolRequires keys must be non-empty skill names");
      if (!Array.isArray(tools))
        throw new Error("Domain schema: skills.toolRequires." + key + " must be an array of tool names");
      if (tools.some((t) => typeof t !== "string" || t.trim().length === 0))
        throw new Error("Domain schema: skills.toolRequires." + key + " entries must be non-empty tool names");
    }
  }
  // compaction guards — fail-fast on out-of-range. Unknown keys are fail-fast
  // for the same reason as [budget]: a silently dropped threshold is a policy
  // that never takes effect, so a typo would read as "not set".
  const c = schema.compaction;
  if (c !== undefined) {
    if (typeof c !== "object" || c === null || Array.isArray(c))
      throw new Error("Domain schema: compaction must be a table");
    const unknownCompactionKeys = Object.keys(c as Record<string, unknown>).filter((k) => !COMPACTION_CONFIG_KEYS.includes(k));
    if (unknownCompactionKeys.length > 0)
      throw new Error("Domain schema: compaction unknown key(s) " + unknownCompactionKeys.map((k) => JSON.stringify(k)).join(", ") + " — supported keys: " + COMPACTION_CONFIG_KEYS.join(", "));
    if (c.model !== undefined && typeof c.model !== "string")
      throw new Error("Domain schema: compaction.model must be a string");
    if (c.lowWatermark !== undefined) {
      if (typeof c.lowWatermark === "number") {
        // #113/CodeRabbit #161: NaN/Infinity slipped through `< 50000` and were
        // only rejected inside the fail-open consolidate path, silently
        // disabling L0. Reject them here, matching scripts/validate-domains.mjs.
        if (!Number.isFinite(c.lowWatermark) || c.lowWatermark < 50000)
          throw new Error("Domain schema: compaction.lowWatermark must be >= 50000");
      } else if (c.lowWatermark === null || typeof c.lowWatermark !== "object") {
        throw new Error("Domain schema: compaction.lowWatermark must be a number or {fraction}");
      } else {
        const f = c.lowWatermark.fraction;
        if (typeof f !== "number" || !Number.isFinite(f) || !(f > 0 && f < 1))
          throw new Error("Domain schema: compaction.lowWatermark.fraction must be in (0,1)");
      }
    }
    if (c.reuseCap !== undefined && (typeof c.reuseCap !== "number" || !Number.isFinite(c.reuseCap) || c.reuseCap < 1))
      throw new Error("Domain schema: compaction.reuseCap must be a finite number >= 1");
    // #493: a string "3" used to be coerced by the loop bound, while NaN ran
    // zero rounds after paying for the gap model call. Both are config faults,
    // so they fail here where the operator can see the field name.
    if (c.sufficiencyMaxRerounds !== undefined && !isValidSufficiencyRerounds(c.sufficiencyMaxRerounds))
      throw new Error("Domain schema: compaction.sufficiencyMaxRerounds must be an integer in 0.." + MAX_SUFFICIENCY_REROUNDS + " (0 turns the reround off)");
  }
  // #187: [budget] shape. Unknown keys are fail-fast for the same reason as
  // sources.vertical: a silently dropped cap is a policy that never takes
  // effect. Missing caps are legal ("no cap"); explicit 0 is legal and means
  // "reject every reserve" — the two states must stay distinguishable.
  const b = schema.budget;
  if (b !== undefined) {
    if (typeof b !== "object" || b === null || Array.isArray(b))
      throw new Error("Domain schema: budget must be a table");
    const budgetKeys = ["tokenCap", "usdCap", "callCap", "outputReserveTokens"];
    const unknownBudgetKeys = Object.keys(b as Record<string, unknown>).filter((k) => !budgetKeys.includes(k));
    if (unknownBudgetKeys.length > 0)
      throw new Error("Domain schema: budget unknown key(s) " + unknownBudgetKeys.map((k) => JSON.stringify(k)).join(", ") + " — supported keys: " + budgetKeys.join(", "));
    for (const key of budgetKeys) {
      const value = (b as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        throw new Error("Domain schema: budget." + key + " must be a finite number >= 0");
      // token/call counts and the output reserve are integer quantities; a
      // fractional token cap would be silently truncated by SQLite and hide a
      // config mistake.
      if (key !== "usdCap" && !Number.isInteger(value))
        throw new Error("Domain schema: budget." + key + " must be an integer >= 0");
    }
  }
  // #996: [research] shape. Unknown keys are fail-fast for the same reason as
  // [compaction]: a typo would read as "not set" and quietly keep the default,
  // so the operator would believe a cap took effect that never did.
  const research = schema.research;
  if (research !== undefined) {
    if (typeof research !== "object" || research === null || Array.isArray(research))
      throw new Error("Domain schema: research must be a table");
    const unknownResearchKeys = Object.keys(research as Record<string, unknown>).filter((k) => !RESEARCH_CONFIG_KEYS.includes(k));
    if (unknownResearchKeys.length > 0)
      throw new Error("Domain schema: research unknown key(s) " + unknownResearchKeys.map((k) => JSON.stringify(k)).join(", ") + " — supported keys: " + RESEARCH_CONFIG_KEYS.join(", "));
    for (const key of RESEARCH_CONFIG_KEYS) {
      const value = (research as Record<string, unknown>)[key];
      if (value === undefined) continue;
      const bound = RESEARCH_LIMITS[key as keyof typeof RESEARCH_LIMITS];
      if (typeof value !== "number" || !Number.isInteger(value) || value < bound.min || value > bound.max) {
        // Echo strings quoted: a bare 6 would read as the valid number being rejected.
        const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
        throw new Error("Domain schema: research." + key + "=" + shown + " must be an integer in " + bound.min + ".." + bound.max);
      }
    }
  }
  // #277: [entityAliases] shape. Every value must be a list of 2+ names: a
  // one-name list is a declaration with nothing to declare, and accepting it
  // would let a typo read as a working mapping. Unknown TOML shapes are
  // fail-fast for the same reason as [budget]: a silently dropped mapping is a
  // policy that never takes effect, and the user would conclude the feature is
  // broken rather than misconfigured.
  const ea = schema.entityAliases;
  if (ea !== undefined) {
    if (typeof ea !== "object" || ea === null || Array.isArray(ea))
      throw new Error("Domain schema: entityAliases must be a table of name lists");
    for (const [key, names] of Object.entries(ea as Record<string, unknown>)) {
      if (!Array.isArray(names) || names.length < 2)
        throw new Error("Domain schema: entityAliases." + JSON.stringify(key) + " must be a list of at least 2 names");
      const bad = names.filter((n) => typeof n !== "string" || n.trim().length < 2);
      if (bad.length > 0)
        throw new Error("Domain schema: entityAliases." + JSON.stringify(key) + " entries must be names of at least 2 characters; invalid: " + JSON.stringify(bad));
    }
  }
}