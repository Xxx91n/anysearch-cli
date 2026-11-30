// The one rule for "this is a domain name, not a path": a domain name is
// joined into `join(dir, name + ".toml")`, so it is checked right before the
// join. No character whitelist — names may be Chinese or contain dots.

/** The rule text, shared by the error message and operator-facing summaries. */
export const DOMAIN_NAME_RULE =
  "领域名要写成不带路径的单名，不能是 . 或 ..，不能含 /、\\ 或空字符";

export class InvalidDomainNameError extends Error {
  /** Stable type marker: message text may change, classifiers may not. */
  readonly code = "InvalidDomainName";
  /** The rejected value as a readable string (non-strings keep their shape). */
  readonly domainName: string;
  /** Trimmed name when the value was a string, "" otherwise. */
  readonly trimmed: string;
  /** False for a non-string value (a TOML `base` can be a number/array); such a value is never the requested name. */
  readonly wasString: boolean;

  constructor(value: unknown) {
    const wasString = typeof value === "string";
    let shown: string;
    try {
      shown = wasString ? value : (JSON.stringify(value) ?? String(value));
    } catch {
      shown = String(value);
    }
    // Strings get quotes (whitespace and NUL stay visible); a non-string is
    // already JSON text and would only be escaped twice if stringified again.
    super("名字不合法：" + (wasString ? JSON.stringify(shown) : shown) + "（" + DOMAIN_NAME_RULE + "）");
    this.name = "InvalidDomainNameError";
    this.domainName = shown;
    this.trimmed = wasString ? (value as string).trim() : "";
    this.wasString = wasString;
  }
}

/** Returns the trimmed name, or throws `InvalidDomainNameError`. */
export function assertDomainName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    /[\\/]/.test(trimmed) ||
    trimmed.includes("\0")
  ) {
    throw new InvalidDomainNameError(name);
  }
  return trimmed;
}

/** The trimmed name, or null when it is not a legal name (no throw). */
export function tryDomainName(name: unknown): string | null {
  try {
    return assertDomainName(name);
  } catch {
    return null;
  }
}

export function isInvalidDomainNameError(e: unknown): e is InvalidDomainNameError {
  // The code survives two bundles carrying their own copy of the class;
  // the message prefix is the fallback for errors from an older copy.
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return code === "InvalidDomainName" || e.message.startsWith("名字不合法：");
}
