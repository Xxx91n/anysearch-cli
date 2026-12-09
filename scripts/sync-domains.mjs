// Ship the repo-root domains/*.toml into a package tarball so an installed
// `ans` / `ans-mcp` resolves builtin domains. The target directory is
// root-relative: apps/cli/domains, apps/mcp/domains.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const selfRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const root = resolve(process.env.ANS_SYNC_DOMAINS_ROOT || selfRoot);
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
// The next line is the script's one destructive step. Accept only a package's
// own `domains/` directory, and never the repo root or the source we copy from.
if (
  dst === root
  || dst === src
  || !dst.startsWith(root + sep)
  || basename(dst) !== "domains"
  || !existsSync(join(dirname(dst), "package.json"))
) {
  console.error("sync-domains: refusing target, expected <package>/domains under the repo: " + dst);
  process.exit(1);
}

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
