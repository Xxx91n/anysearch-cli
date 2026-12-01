// x-ans-project: the host's workspace on HTTP MCP requests. The header name and
// the value codec live together here so the two ends cannot drift.
export const ANS_PROJECT_HEADER = "x-ans-project";

/** Encode a project root for the header (HTTP values are ByteString-only). */
export function encodeProjectHeader(root: string): string {
  return encodeURIComponent(root);
}

/**
 * Decode a header value back to a filesystem path. Two or more values are
 * ambiguous and count as absent; invalid percent-encoding also counts as absent
 * (never used raw, so a bad encoding cannot slip through as a path).
 */
export function decodeProjectHeader(raw: string | string[] | undefined): string | undefined {
  if (Array.isArray(raw) && raw.length !== 1) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0) return undefined;
  try {
    return decodeURIComponent(candidate);
  } catch {
    return undefined;
  }
}
