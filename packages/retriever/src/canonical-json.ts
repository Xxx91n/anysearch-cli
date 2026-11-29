// Canonical JSON with sorted keys. One rule for every comparison that hashes or
// diffs a value: the fusion-registry pin, the ledger's drift check, and the two
// attribution digests. A leaf: no imports.
export function canonicalize(v: unknown): string {
  // undefined, functions and symbols have no JSON form. Stringifying them yields
  // `undefined` — or drops the key — so a digest built on the result is not a
  // digest of the value that was passed. Refuse here, not at createHash later.
  if (v === undefined || typeof v === "function" || typeof v === "symbol") {
    throw new TypeError("canonicalize: " + typeof v + " has no JSON form");
  }
  if (v === null || typeof v !== "object") return JSON.stringify(v) as string;
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(o[k])).join(",") + "}";
}
