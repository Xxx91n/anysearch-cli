#!/usr/bin/env node
// PROTOTYPE P3 runner — one real `ans chat` run where the model is asked to
// emit 3 search calls in one assistant turn, then analyze the PI session record
// for the anysearch:tool-started timestamps.
//
// Usage (from repo root, after `pnpm -C apps/cli build`):
//   node prototype/research-mode/p3/run-real.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cli = join(repoRoot, "apps", "cli", "bin", "ans.cjs");
const analyzer = join(repoRoot, "prototype", "research-mode", "analyze-tool-timing.mjs");

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const out = resolve(repoRoot, arg("--out", join("prototype", "research-mode", "p3", "runs", new Date().toISOString().replace(/[:.]/g, "-"))));
const question = arg(
  "--question",
  "请在同一轮里同时发出 3 条 search 调用（不要调用 fetch），分别搜索：TypeScript 5.9 release notes、Node.js 24 release notes、pnpm 11 release notes。拿到三条结果后，用一句话总结这三个版本各自最重要的变化。",
);

if (!existsSync(cli)) {
  console.error("missing " + cli + " — run `pnpm -C apps/cli build` first");
  process.exit(1);
}

mkdirSync(out, { recursive: true });
const piDir = join(out, "pi-sessions");
mkdirSync(piDir, { recursive: true });
const env = {
  ...process.env,
  ANS_DOMAIN: "research",
  ANS_DB_PATH: join(out, "anysearch.db"),
  ANS_PI_SESSION_DIR: piDir,
};

console.log("[proto-p3] running ans chat -p");
const startedAt = Date.now();
const result = spawnSync(process.execPath, [cli, "chat", "-p", question], {
  cwd: out,
  env,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
  timeout: 10 * 60 * 1000,
});
const elapsedMs = Date.now() - startedAt;
writeFileSync(join(out, "stdout.txt"), result.stdout ?? "", "utf8");
writeFileSync(join(out, "stderr.txt"), result.stderr ?? "", "utf8");
console.log("[proto-p3] exit=" + result.status + " elapsedMs=" + elapsedMs);

const sessions = existsSync(piDir)
  ? readdirSync(piDir).filter((f) => f.endsWith(".jsonl")).map((f) => join(piDir, f))
  : [];
sessions.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const sessionFile = sessions[0];
if (!sessionFile) {
  console.error("[proto-p3] no PI session record found under " + piDir);
  process.exit(1);
}
const timing = spawnSync(process.execPath, [analyzer, sessionFile], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (timing.status !== 0) {
  console.error(timing.stderr);
  process.exit(1);
}
writeFileSync(join(out, "timing.json"), timing.stdout, "utf8");
const parsed = JSON.parse(timing.stdout);
for (const batch of parsed.batches) {
  console.log("[proto-p3] batch assistant#" + batch.assistantIndex +
    " calls=" + batch.calls.map((c) => c.name).join(",") +
    " startSpreadMs=" + batch.startSpreadMs +
    " wallMs=" + batch.wallMs +
    " parallelByStartSpread=" + batch.parallelByStartSpread);
}
