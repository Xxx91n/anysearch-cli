// dependabot 只认 directory 里写的目录，不跟着 pnpm-workspace 的 glob 走。
// 新加一个包而忘了在 dependabot.yml 里配 npm 条目，这个包就静默失去更新。
// 这里把 workspace 认到的目录跟条目列表对一遍，不一致就失败。
//
// 不支持 dependabot 的 `directories:` 多目录写法；本仓库只用 directory。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readWorkspace } from "../preflight-plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function dependabotNpmDirectories(root) {
  const yaml = fs.readFileSync(path.join(root, ".github", "dependabot.yml"), "utf8");
  const lines = yaml.split("\n").map((l) => l.replace(/(^|\s)#.*$/, ""));
  const dirs = [];
  let ecosystem = "";
  for (const line of lines) {
    const eco = /package-ecosystem\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (eco && /^\s*-\s*package-ecosystem/.test(line)) ecosystem = eco[1];
    const dir = /^\s*directory\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (dir && ecosystem === "npm") dirs.push(dir[1].replace(/\/+$/, "") || "/");
  }
  return dirs.sort();
}

test("every workspace package has a dependabot npm entry", () => {
  const packages = readWorkspace(ROOT);
  assert.ok(Array.isArray(packages) && packages.length > 0,
    "pnpm-workspace.yaml 读不出来，这个检查本身坏了");
  // dependabot 写 "/apps/cli"，readWorkspace 给 "apps/cli"。
  const got = new Set(dependabotNpmDirectories(ROOT).map((d) => d.replace(/^\/+/, "")).filter(Boolean));
  const missing = packages.map((p) => p.dir).filter((dir) => !got.has(dir));
  assert.deepEqual(missing, [],
    "packages without a dependabot npm entry (add one to .github/dependabot.yml): " + missing.join(", "));
});
