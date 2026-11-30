// The one rule for "this is a domain name, not a path": a domain name is
// joined into `join(dir, name + ".toml")`, so it is checked right before the
// join. No character whitelist — names may be Chinese or contain dots.

export class InvalidDomainNameError extends Error {
  readonly domainName: string;
  /**
   * False when the rejected value came in as a non-string (a TOML `base` can
   * be a number or an array). Classifiers must not treat those as the
   * requested name: stringifying `["docs"]` would make a bad base look
   * exactly like an invalid declaration for a domain called `docs`.
   */
  readonly wasString: boolean;

  constructor(domainName: unknown) {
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

export function isInvalidDomainNameError(e: unknown): e is InvalidDomainNameError {
  // Message prefix, like isDomainSchemaError / isDomainNotFoundError: the
  // classifier keeps working when two bundles carry their own copy of the class.
  return e instanceof Error && e.message.startsWith("名字不合法：");
}
