// 宿主层直接喂上下文就能测：不设 HOME、不起整条 ans doctor。
//
// 钉的是行名和顺序（每个宿主「配置」「实际连接」，最后一条「换版后待重连」）、
// 三种现状说法（没接入 / 冲突 / 已接好），以及换版记录的两种结论。行怎么渲染、
// 退出码怎么算仍归 diagnostics 和命令层，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ansUpgradeHistoryPathFor, ansUserWiringDirFor } from "@anysearch-cli/store";
import { produceHost } from "../src/commands/doctor/host.js";
import { listHostIds } from "../src/host-wiring/hosts.js";
import { runHostOperation } from "../src/host-wiring/run.js";

function makeRoots(): { root: string; project: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-host-"));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, project, home };
}

function produce(project: string, home: string, env: NodeJS.ProcessEnv = {}) {
  return produceHost({ cwd: project, configHome: home, env });
}

test("produceHost: 行名和顺序固定，空目录里每个宿主都报「还没接入」", () => {
  const { root, project, home } = makeRoots();
  try {
    const entries = produce(project, home);
    const expectedNames = listHostIds().flatMap((id) => [`宿主 ${id} 配置`, `宿主 ${id} 实际连接`]);
    expectedNames.push("换版后待重连");
    assert.deepEqual(entries.map((entry) => entry.name), expectedNames);
    assert.ok(entries.every((entry) => entry.layer === "host"), "整层都归 host");
    for (const entry of entries) {
      if (entry.name.endsWith(" 实际连接")) {
        assert.equal(entry.state, "unchecked", entry.name);
        assert.equal(entry.mode, "live", entry.name);
      } else {
        assert.equal(entry.state, "unconfigured", entry.name + "：" + entry.detail);
        assert.equal(entry.mode, "offline", entry.name);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 接好一个宿主后配置行可用并多一条待信任，其他宿主不受影响", async () => {
  const { root, project, home } = makeRoots();
  try {
    const connected = await runHostOperation("connect", "claude", {
      projectRoot: project,
      home,
      stdout: () => {},
      verifyIo: false,
    });
    assert.equal(connected.code, 0, "测试夹具自己要先接好");

    const entries = produce(project, home);
    const config = entries.find((entry) => entry.name === "宿主 claude 配置");
    assert.equal(config?.state, "ready", config?.detail);
    const trust = entries.find((entry) => entry.name === "宿主 claude 待信任");
    assert.equal(trust?.state, "unchecked");
    assert.equal(trust?.mode, "live");
    assert.equal(entries.find((entry) => entry.name === "宿主 codex 配置")?.state, "unconfigured");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: CODEX_HOME 与 connect 看同一个目标路径", async () => {
  const { root, project, home } = makeRoots();
  try {
    const codexHome = join(home, "custom-codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-5"\n', "utf8");
    const env = { CODEX_HOME: codexHome };
    const connected = await runHostOperation("connect", "codex", {
      projectRoot: project,
      home,
      env,
      stdout: () => {},
      verifyIo: false,
    });
    assert.equal(connected.code, 0, "测试夹具自己要先接到 CODEX_HOME");

    const entries = produce(project, home, env);
    const config = entries.find((entry) => entry.name === "宿主 codex 配置");
    assert.equal(config?.state, "ready", config?.detail);
    const fallback = produce(project, home, {});
    const fallbackConfig = fallback.find((entry) => entry.name === "宿主 codex 配置");
    assert.equal(fallbackConfig?.state, "unconfigured", fallbackConfig?.detail);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: CODEX_HOME 不是绝对路径时报失败", () => {
  const { root, project, home } = makeRoots();
  try {
    const entries = produce(project, home, { CODEX_HOME: "codex" });
    const config = entries.find((entry) => entry.name === "宿主 codex 配置");
    assert.equal(config?.state, "failed", config?.detail);
    assert.match(config?.detail ?? "", /CODEX_HOME 得是绝对路径/);
    assert.match(config?.detail ?? "", /「codex」/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 槽位被别人占了报失败，没有被同名候选盖过去", () => {
  const { root, project, home } = makeRoots();
  try {
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          // 一组里混着我们的命令和别人的命令：拆不开就不能覆盖，这条要报冲突。
          PreToolUse: [{
            matcher: ".*",
            hooks: [
              { type: "command", command: "ans-hook-claude" },
              { type: "command", command: "someone-else-hook" },
            ],
          }],
        },
      }),
    );

    const entries = produce(project, home);
    const config = entries.find((entry) => entry.name === "宿主 claude 配置");
    assert.equal(config?.state, "failed", config?.detail);
    assert.match(config?.detail ?? "", /冲突\/读不了/);
    assert.equal(entries.find((entry) => entry.name === "宿主 codebuddy 配置")?.state, "unconfigured");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 上次接线没收尾时报失败，并给修复入口", () => {
  const { root, project, home } = makeRoots();
  try {
    const wiring = ansUserWiringDirFor(home);
    mkdirSync(wiring, { recursive: true });
    writeFileSync(
      join(wiring, "journal.jsonl"),
      JSON.stringify({
        id: "left-behind",
        ts: new Date().toISOString(),
        op: "connect",
        host: "codex",
        status: "planned",
        files: [{ path: join(home, ".codex/config.toml"), scope: "user", written: false, verified: false }],
      }) + "\n",
    );

    const entries = produce(project, home);
    const config = entries.find((entry) => entry.name === "宿主 codex 配置");
    assert.equal(config?.state, "failed", config?.detail);
    assert.match(config?.detail ?? "", /没收尾/);
    assert.match(config?.detail ?? "", /ans host repair codex/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 换版记录从传进来的家目录读，待重连数量决定结论", () => {
  const { root, project, home } = makeRoots();
  try {
    const historyPath = ansUpgradeHistoryPathFor(home);
    mkdirSync(join(home, ".ans"), { recursive: true });
    const record = {
      version: 1,
      at: new Date().toISOString(),
      from: { buildId: null, version: null, commit: null, builtAt: null },
      to: { buildId: null, version: null, commit: null, builtAt: null },
      pendingReconnect: [{ entry: "mcp", pid: 1, build: null, startedAt: new Date().toISOString() }],
      unknownReconnect: [],
    };
    writeFileSync(historyPath, JSON.stringify([record]));

    const pending = produce(project, home).find((entry) => entry.name === "换版后待重连");
    assert.equal(pending?.state, "unconfigured", pending?.detail);
    assert.match(pending?.detail ?? "", /1 个入口还活着/);

    writeFileSync(historyPath, JSON.stringify([{ ...record, pendingReconnect: [] }]));
    const clear = produce(project, home).find((entry) => entry.name === "换版后待重连");
    assert.equal(clear?.state, "ready", clear?.detail);
    assert.match(clear?.detail ?? "", /没有留下待重连的入口/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
