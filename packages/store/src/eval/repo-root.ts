// The monorepo root, found the same way everywhere: walk up until turbo.json.
// The eval report script and the store CLI both need it; counting `..` instead
// breaks silently the moment a file moves one level.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function repoRoot(): string {
  let d = dirname(fileURLToPath(import.meta.url));
  for (; ;) {
    if (existsSync(join(d, "turbo.json"))) return d;
    const p = dirname(d);
    if (p === d) throw new Error("turbo.json not found walking up from " + d);
    d = p;
  }
}
