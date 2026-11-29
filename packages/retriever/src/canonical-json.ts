// Canonical JSON with sorted keys. One rule for every comparison that hashes or
// diffs a value: the fusion-registry pin, the ledger's drift check, and the two
// attribution digests. A leaf: no imports.
export function canonicalize(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)!;
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(o[k])).join(",") + "}";
}
