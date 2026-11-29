// #722: the one rule for "this string is a domain name, not a path".
//
// A domain name reaches `join(dir, name + ".toml")` from CLI argv, ANS_DOMAIN,
// the persisted config, and a parent TOML's `base`. Only the CLI argv path used
// to check it, so an env override or a hand-edited config could point the
// loader outside the domains directory. Validation belongs next to the join.
//
// The accepted shape is deliberately small: trim, non-empty, not "." or "..",
// no path separator, no NUL. No character whitelist — existing names may be
// Chinese or contain dots.

export class InvalidDomainNameError extends Error {
  readonly domainName: string;
  /**
   * False when the rejected value came in as a non-string (e.g. a TOML
   * `base = 123` or `base = ["docs"]`). Classifiers must not treat those as
   * the requested name: stringifying `["docs"]` would make a bad base look
   * exactly like an invalid declaration for a domain that happens to be
   * called `docs`.
   */
  readonly wasString: boolean;

  constructor(domainName: string) {
    const wasString = typeof domainName === "string";
    const shown = wasString ? domainName : String(domainName);
    super(
      "名字不合法：" + JSON.stringify(shown) +
      "（领域名要写成不带路径的单名，不能是 . 或 ..，不能含 / 或 \\）",
    );
    this.name = "InvalidDomainNameError";
    this.domainName = shown;
    this.wasString = wasString;
  }
}

/** Returns the trimmed name, or throws `InvalidDomainNameError`. */
export function assertDomainName(name: string): string {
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

export function isInvalidDomainNameError(e: unknown): e is InvalidDomainNameError {
  // Message prefix, like isDomainSchemaError / isDomainNotFoundError: the
  // classifier keeps working when two bundles carry their own copy of the class.
  return e instanceof Error && e.message.startsWith("名字不合法：");
}
