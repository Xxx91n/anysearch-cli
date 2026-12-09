// Ship the repo-root domains/*.toml into a package tarball so an installed
// `ans` / `ans-mcp` resolves builtin domains (B1). The target directory is
// root-relative: apps/cli/domains, apps/mcp/domains.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "domains");
const target = process.argv[2];

if (!target) {
  console.error("sync-domains: missing target dir, e.g. apps/cli/domains");
  process.exit(1);
}
if (!existsSync(src)) {
  console.error("sync-domains: source dir missing: " + src);
  process.exit(1);
}

const dst = resolve(root, target);
rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });
let n = 0;
for (const f of readdirSync(src)) {
  if (f.endsWith(".toml")) {
    cpSync(join(src, f), join(dst, f));
    n++;
  }
}
console.log("sync-domains: " + n + " toml(s) -> " + dst);
