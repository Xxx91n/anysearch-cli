// dependabot 的 npm 生态在它拿到的 directory 里找 lockfile。本仓库只有根目录一份
// pnpm-lock.yaml，而它覆盖全部 workspace importer；子目录条目没有自己的 lockfile，
// 真实调度会报「找不到 lockfile」。所以 npm 通道只能有根目录一条。
// 这里同时守住两件事：条目还在根目录，每个 workspace 包都在 lockfile 里有 importer。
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
    // A new `- package-ecosystem` entry resets the ecosystem, so key order
    // inside one entry cannot assign a directory to the previous entry.
    const eco = /^\s*-\s*package-ecosystem\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (eco) ecosystem = eco[1];
    const dir = /^\s*directory\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (dir && ecosystem === "npm") dirs.push(dir[1].replace(/\/+$/, "") || "/");
  }
  return dirs.sort();
}

test("dependabot npm reads the root lockfile that covers every workspace package", () => {
  const packages = readWorkspace(ROOT);
  assert.ok(Array.isArray(packages) && packages.length > 0,
    "pnpm-workspace.yaml 读不出来，这个检查本身坏了");

  assert.deepEqual(dependabotNpmDirectories(ROOT), ["/"],
    "npm 通道只能有根目录一条：子目录没有自己的 lockfile，dependabot 不会开 PR");

  // The root entry is only enough if the root lockfile actually knows every
  // package as an importer. A package missing from the lockfile is a package
  // dependabot cannot update through that entry.
  const lock = fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8");
  const missing = packages
    .map((p) => p.dir)
    .filter((dir) => !new RegExp("^  " + dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ":", "m").test(lock));
  assert.deepEqual(missing, [],
    "workspace packages without a pnpm-lock.yaml importer: " + missing.join(", "));
});
