// Shared TOML parse diagnostics for the user config readers. Not re-exported
// from the store's public entry point; `config-llm` and `config-recall` use it
// directly.
import { parse as tomlParse, TomlError } from "smol-toml";

/** Parse one config file; the caller decides how a fault fails. */
export function parseTomlRoot(toml: string): { root: Record<string, unknown> } | { error: unknown } {
  try {
    return { root: tomlParse(toml) as Record<string, unknown> };
  } catch (error) {
    return { error };
  }
}

/**
 * Only the diagnostic head of a TOML parse error, plus the line and column
 * `TomlError` records — never the snippet, which can be `api_key = "sk-…"`.
 * Both config readers truncate the same way.
 */
export function tomlParseDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const head = message.split("\n")[0].trim() || "invalid TOML";
  if (error instanceof TomlError) return head + " at line " + error.line + ", column " + error.column;
  return head;
}
