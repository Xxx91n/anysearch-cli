// Filesystem fixture for the recall allowlist tests. Not a *.test.ts file —
// imported by tests, never run directly.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A temp user root whose `[recall].projects` names exactly `entries`. */
export function allowlistHome(entries: readonly string[]): string {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-recall-home-"));
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(
    join(home, ".ans", "config.toml"),
    "[recall]\nprojects = [" + entries.map((entry) => JSON.stringify(entry)).join(", ") + "]\n",
    "utf8",
  );
  return home;
}
