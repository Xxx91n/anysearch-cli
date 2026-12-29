// ans domain: switch or show Active Domain (cc-persona TOML).
// decision 4A: loads TOML from domains/<name>.toml convention directory.
// G016: persists domain to ~/.ans/config.env for cross-session recall.
//
// #306: validate first, persist second. The old order wrote the name and then
// tried to load it, so a typo left a persisted selection that resolves to
// silent full-fanout — and the command still exited 0. Now a name that does not
// resolve changes nothing: the previous selection stays, and the exit code says
// the switch did not happen.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorText } from "../error-text.js";
import { configPath, readConfig, writeConfig } from "../config-env";
import { domainSearchDirs } from "../db";
import {
  captureHostEnv,
  describeDomainFailure,
  describeDomainFallback,
  resolveDomainConstraint,
  type DomainConstraint,
} from "@anysearch-cli/kernel";
import {
  ansProjectDomainsDirFor,
  ansUserDomainsDir,
  assertDomainName,
  isInvalidDomainNameError,
  listDomainTomls,
  samePath,
} from "@anysearch-cli/store";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";

// Domain names discoverable on the resolution chain (shared lister; one
// implementation for both call sites).
function listDomains(dirs: string[]): Set<string> {
  return new Set([...listDomainTomls(dirs).keys()].map((f) => f.replace(/\.toml$/, "")));
}

function printAvailable(dirs: string[]): void {
  const names = listDomains(dirs);
  if (names.size > 0) console.log("可选：" + [...names].join(", "));
}

// Design: 只警告只在项目 .ans/domains 里的领域 — CLI 能加载，共享 daemon 在 ~/.ans/mcp-neutral 看不到。
function projectOnlyScope(
  dirs: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): { projectDir: string; globalDirs: string[] } | undefined {
  const projectDir = ansProjectDomainsDirFor(cwd, env);
  // 中性目录没有项目；cwd 是 home 时项目目录就是 ~/.ans/domains，都不用检查。
  if (projectDir === undefined || !dirs.some((dir) => samePath(dir, projectDir)) ||
      samePath(projectDir, ansUserDomainsDir(env))) {
    return undefined;
  }
  return { projectDir, globalDirs: dirs.filter((dir) => !samePath(dir, projectDir)) };
}

function projectOnlyDomains(dirs: string[], env: NodeJS.ProcessEnv, cwd: string): string[] {
  const scope = projectOnlyScope(dirs, env, cwd);
  if (!scope) return [];
  const projectFiles = listDomainTomls([scope.projectDir]);
  if (projectFiles.size === 0) return [];
  const globalFiles = listDomainTomls(scope.globalDirs);
  return [...projectFiles.keys()]
    .filter((file) => !globalFiles.has(file))
    .map((file) => file.replace(/\.toml$/, ""))
    .sort();
}

function isProjectOnlyDomain(name: string, dirs: string[], env: NodeJS.ProcessEnv, cwd: string): boolean {
  const scope = projectOnlyScope(dirs, env, cwd);
  if (!scope || !existsSync(join(scope.projectDir, name + ".toml"))) return false;
  return !scope.globalDirs.some((dir) => existsSync(join(dir, name + ".toml")));
}

function warnProjectOnlyDomains(names: string[]): void {
  if (names.length === 0) return;
  process.stderr.write(
    "警告：领域 " + names.join("、") + " 只在项目 .ans/domains 里；共享 MCP 服务启动时没带对应 ANS_DOMAINS_DIR 就看不到它们。\n" +
    "共享服务使用的领域请放到 ANS_DOMAINS_DIR 或 ~/.ans/domains。\n",
  );
}

function printResolved(constraint: Extract<DomainConstraint, { state: "established" }>): void {
  const schema = constraint.schema;
  console.log("  信息源：" + schema.sources.enabled.join(", "));
  console.log("  技能：" + schema.skills.active.join(", "));
  console.log("  可用工具：" + schema.hooks.toolWhitelist.join(", "));
  console.log("  领域检索适配器：" + schema.rag.adapter);
}

export async function runDomain(args: string[]): Promise<number> {
  // The persisted selection is already in the env (index.ts rehydrates it), so
  // `resolveActiveDomain` sees exactly what every other command sees. readConfig
  // is only here to say WHERE the selection came from.
  const host = captureHostEnv();
  const persisted = readConfig(host.env);
  const dirs = domainSearchDirs(host.env, host.cwd);
  const active = resolveActiveDomain(host.env);
  const current = active.name;

  if (args.length === 0) {
    const projectOnly = projectOnlyDomains(dirs, host.env, host.cwd);
    const constraint = resolveDomainConstraint({
      name: active.name,
      declared: active.declared,
      dirs,
    });
    console.log("当前领域：" + current + (active.declared ? "" : "（没指定，用默认）"));
    if (persisted.ANS_DOMAIN) {
      console.log("  记在 " + configPath(host.env) + " 里");
    }
    if (constraint.state === "failed") {
      // #306: a declared domain that will stop every command is a failure to
      // report; a convention default that is simply absent is a legal state and
      // must not exit non-zero over it.
      if (constraint.fatal) {
        process.stderr.write(describeDomainFailure(constraint) + "\n");
        warnProjectOnlyDomains(projectOnly);
        printAvailable(dirs);
        return 1;
      }
      process.stderr.write(describeDomainFallback(constraint) + "\n");
    }
    if (constraint.state === "established") printResolved(constraint);
    warnProjectOnlyDomains(projectOnly);
    printAvailable(dirs);
    console.log("换领域：ans domain <名字>");
    return 0;
  }

  // The name goes into a file path, so the accepted shape is a bare name. The
  // rule lives in the store because env/config/`base` reach the loader too;
  // this command uses the same function so the accepted shape cannot drift.
  let newDomain: string;
  try {
    newDomain = assertDomainName(args[0]!);
  } catch (e) {
    // The shape error prints the store's own message (it quotes the rejected
    // value and the rule, one wording everywhere); anything else is a real
    // fault and surfaces as itself.
    if (!isInvalidDomainNameError(e)) throw e;
    process.stderr.write(e.message + "\n");
    printAvailable(dirs);
    return 2;
  }
  // Validate the whole thing — file, inheritance chain, every field — before
  // anything is written. Nothing below can leave the old selection replaced by
  // one that does not load.
  const constraint = resolveDomainConstraint({ name: newDomain, declared: true, dirs });
  if (constraint.state === "failed") {
    process.stderr.write(
      "没换成 " + newDomain + "。原来用的是 " + current + "，没动。\n" +
      describeDomainFailure(constraint) + "\n",
    );
    printAvailable(dirs);
    return 1;
  }
  if (constraint.state === "established") {
    // The file loads; now it has to be writable. A write fault is a failed
    // switch too: only the saved config counts, so a failed write changes
    // nothing.
    try {
      writeConfig("ANS_DOMAIN", newDomain, host.env);
    } catch (e) {
      process.stderr.write(
        "没换成 " + newDomain + "。配置写不进去（" + errorText(e) + "），" +
        "原来用的是 " + current + "，没动。\n",
      );
      return 1;
    }
    console.log("领域已换成：" + newDomain);
    console.log("  记在 " + configPath(host.env) + " 里，下次也用它");
    printResolved(constraint);
    if (isProjectOnlyDomain(newDomain, dirs, host.env, host.cwd)) warnProjectOnlyDomains([newDomain]);
    return 0;
  }
  process.stderr.write("没换成 " + newDomain + "：没有可用的领域配置。\n");
  return 1;
}
