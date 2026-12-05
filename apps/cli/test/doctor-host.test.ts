// 宿主层直接喂上下文就能测：不设 HOME、不起整条 ans doctor。
//
// 钉的是行名和顺序（每个宿主「配置」「实际连接」，最后一条「换版后待重连」）、
// 三种现状说法（没接入 / 冲突 / 已接好），以及换版记录的两种结论。行怎么渲染、
// 退出码怎么算仍归 diagnostics 和命令层，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  ansUpgradeHistoryPathFor,
  ansUserWiringDirFor,
  mapMcpClientId,
  SqliteObservationStore,
} from "@anysearch-cli/store";
import type { DiagJson } from "../src/diagnostics.js";
import { runDoctor } from "../src/commands/doctor.js";
import { produceHost } from "../src/commands/doctor/host.js";
import { HOST_CLIENT_IDS, listHostIds } from "../src/host-wiring/hosts.js";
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
  return produceHost({ cwd: project, configHome: home, env, db: { path: join(home, "anysearch.db") } });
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
    const unmapped = entries.find((entry) => entry.name === "宿主 codebuddy 实际连接");
    assert.match(unmapped?.detail ?? "", /映射表里没有这家的 clientInfo/, "没认出 clientId 就如实说没认出，不拿 hook 背锅");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 接好一个宿主后配置行可用，实际连接仍只有一条且说清还差什么", async () => {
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
    const actual = entries.filter((entry) => entry.name === "宿主 claude 实际连接");
    assert.equal(actual.length, 1, "验证层和待信任都并进这一行，不再按层拆");
    assert.equal(actual[0]!.state, "unchecked");
    assert.equal(actual[0]!.mode, "live");
    assert.match(actual[0]!.detail ?? "", /信任|重启|hooks/, "要说清还差什么：" + actual[0]!.detail);
    assert.equal(
      entries.filter((entry) => entry.name.startsWith("宿主 claude ") && entry.mode === "live").length,
      1,
      "--strict 下这个宿主的实测项不该从 1 条变成 3 条",
    );
    assert.equal(entries.some((entry) => entry.name.includes("待信任")), false);
    assert.equal(entries.find((entry) => entry.name === "宿主 codex 配置")?.state, "unconfigured");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("HOST_CLIENT_IDS：宿主 id 映射跟着 store 的 mapMcpClientId 走，不另抄一份", () => {
  assert.equal(mapMcpClientId("claude-ai"), HOST_CLIENT_IDS.claude);
  assert.equal(mapMcpClientId("codex-mcp-client"), HOST_CLIENT_IDS.codex);
});

test("produceHost: 离线时翻上次验证结论，ok 翻 ready、failed 翻 failed", async () => {
  const { root, project, home } = makeRoots();
  const wiring = ansUserWiringDirFor(home);
  try {
    const connected = await runHostOperation("connect", "codex", {
      projectRoot: project,
      home,
      env: {},
      stdout: () => {},
      verifyIo: false,
    });
    assert.equal(connected.code, 0, "测试夹具自己要先接好");
    mkdirSync(wiring, { recursive: true });
    // 用「比 connect 更新」的时间，别写死日期：写死的话过了那天这条就变成旧结论。
    const base = {
      ts: new Date(Date.now() + 60_000).toISOString(),
      op: "connect",
      host: "codex",
      status: "done",
      files: [],
    };
    appendFileSync(join(wiring, "journal.jsonl"), JSON.stringify({
      ...base,
      id: "verify-ok",
      checks: [{ layer: "session", state: "ok", detail: "信封齐", ms: 4 }],
      limitation: "临时探针目录建不出来，判定可能受当前目录影响",
    }) + "\n");
    const ok = produce(project, home).find((entry) => entry.name === "宿主 codex 实际连接");
    assert.equal(ok?.state, "ready", ok?.detail);
    assert.equal(ok?.mode, "offline");
    assert.match(ok?.detail ?? "", /上次实测/);
    assert.match(ok?.detail ?? "", /会话层通过/);
    assert.match(ok?.detail ?? "", /注意：临时探针目录建不出来/, "探针限制不能丢，别把带条件的结论说成全过");

    appendFileSync(join(wiring, "journal.jsonl"), JSON.stringify({
      ...base,
      id: "verify-failed",
      ts: new Date(Date.now() + 120_000).toISOString(),
      checks: [{ layer: "session", state: "failed", detail: "hook 输出空但退 0\n第二行不看", ms: 5 }],
    }) + "\n");
    const failed = produce(project, home).find((entry) => entry.name === "宿主 codex 实际连接");
    assert.equal(failed?.state, "failed", failed?.detail);
    assert.equal(failed?.mode, "offline");
    assert.match(failed?.detail ?? "", /会话层失败/);
    assert.match(failed?.detail ?? "", /hook 输出空但退 0/);
    assert.doesNotMatch(failed?.detail ?? "", /第二行不看/, "只带第一行，别把整段 stderr 塞进报告");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 观测账本里有 clientId 就翻 ready 并附最近一次时间，不要求当前项目接好", async () => {
  const { root, project, home } = makeRoots();
  const dbPath = join(home, "anysearch.db");
  try {
    const store = new SqliteObservationStore(dbPath);
    try {
      await store.recordOperation(
        { kind: "mcp", operation: "tools/call", clientId: "claude_code" },
        () => 1,
      );
    } finally {
      store.close();
    }

    const entries = produceHost({ cwd: project, configHome: home, env: {}, db: { path: dbPath } });
    assert.equal(entries.find((entry) => entry.name === "宿主 claude 配置")?.state, "unconfigured");
    const actual = entries.find((entry) => entry.name === "宿主 claude 实际连接");
    assert.equal(actual?.state, "ready", actual?.detail);
    assert.equal(actual?.mode, "offline");
    assert.match(actual?.detail ?? "", /账本里有这家宿主的真实调用/);
    assert.match(actual?.detail ?? "", /tools\/call/);
    assert.match(actual?.detail ?? "", /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "要附最近一次时间");
    assert.match(actual?.detail ?? "", /trace [0-9a-f]{32}/, "要附是哪条 trace");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 账本缺表、旧 schema、坏行各自说清缺什么", () => {
  const { root, project, home } = makeRoots();
  try {
    const noTablePath = join(home, "no-table.db");
    const noTable = new Database(noTablePath);
    noTable.exec("CREATE TABLE something_else (id INTEGER)");
    noTable.close();

    const oldSchemaPath = join(home, "old-schema.db");
    const oldSchema = new Database(oldSchemaPath);
    oldSchema.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL)");
    oldSchema.close();

    const badRowPath = join(home, "bad-row.db");
    const badRow = new Database(badRowPath);
    badRow.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL, client_id TEXT)");
    badRow.prepare("INSERT INTO observability_traces (trace_id, operation, payload_json, client_id) VALUES (?, ?, ?, ?)")
      .run("bad", "tools/call", "not-json", "claude_code");
    badRow.close();

    const noRowPath = join(home, "no-row.db");
    const noRow = new Database(noRowPath);
    noRow.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL, client_id TEXT)");
    noRow.close();

    const notSqlitePath = join(home, "not-sqlite.db");
    writeFileSync(notSqlitePath, "this is not sqlite", "utf8");

    const lockedPath = join(home, "locked.db");
    const locked = new Database(lockedPath);
    locked.exec("CREATE TABLE observability_traces (trace_id TEXT PRIMARY KEY, operation TEXT NOT NULL, payload_json TEXT NOT NULL, client_id TEXT)");
    locked.exec("BEGIN EXCLUSIVE");

    const detailFor = (path: string) => produceHost({
      cwd: project, configHome: home, env: {}, db: { path },
    }).find((entry) => entry.name === "宿主 claude 实际连接")?.detail ?? "";
    try {
      assert.match(detailFor(noTablePath), /还没有观测表/);
      assert.match(detailFor(oldSchemaPath), /缺列（旧库）/);
      assert.match(detailFor(badRowPath), /内容读不出来/);
      assert.match(detailFor(noRowPath), /没有这家的调用记录/);
      assert.match(detailFor(notSqlitePath), /查询出错/);
      assert.match(detailFor(lockedPath), /查询出错/);
    } finally {
      locked.exec("ROLLBACK");
      locked.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 账本里查不到证据时仍是未检查，不报失败", async () => {
  const { root, project, home } = makeRoots();
  try {
    const connected = await runHostOperation("connect", "codex", {
      projectRoot: project,
      home,
      env: {},
      stdout: () => {},
      verifyIo: false,
    });
    assert.equal(connected.code, 0, "测试夹具自己要先接好");

    const actual = produceHost({
      cwd: project, configHome: home, env: {}, db: { path: join(home, "missing.db") },
    }).find((entry) => entry.name === "宿主 codex 实际连接");
    assert.equal(actual?.state, "unchecked", actual?.detail);
    assert.match(actual?.detail ?? "", /查不到账本/, "库文件不在/读不了就说查不到账本，别冒充「没写过」");

    const pathFailed = produceHost({
      cwd: project, configHome: home, env: {}, db: { error: "家目录认不出" },
    }).find((entry) => entry.name === "宿主 codex 实际连接");
    assert.match(pathFailed?.detail ?? "", /库路径没算出来/, "路径没算出来就直说，不拿 hook 背锅");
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
    const actual = entries.find((entry) => entry.name === "宿主 claude 实际连接");
    assert.match(actual?.detail ?? "", /ans host preview claude/, "实际连接那行也要指向同一条修复路");
    assert.doesNotMatch(actual?.detail ?? "", /ans host connect claude/, "别让同一层给两个打架的下一步");
    assert.equal(entries.find((entry) => entry.name === "宿主 codebuddy 配置")?.state, "unconfigured");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceHost: 接线冲突时账本旧证据只当附注，不把配置失败盖成 ready", async () => {
  const { root, project, home } = makeRoots();
  const dbPath = join(home, "anysearch.db");
  try {
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(
      join(project, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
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
    const store = new SqliteObservationStore(dbPath);
    try {
      await store.recordOperation(
        { kind: "mcp", operation: "tools/call", clientId: "claude_code" },
        () => 1,
      );
    } finally {
      store.close();
    }

    const actual = produceHost({ cwd: project, configHome: home, env: {}, db: { path: dbPath } })
      .find((entry) => entry.name === "宿主 claude 实际连接");
    assert.equal(actual?.state, "unchecked", actual?.detail);
    assert.match(actual?.detail ?? "", /ans host preview claude/);
    assert.match(actual?.detail ?? "", /之前有过真实调用/);
    assert.doesNotMatch(actual?.detail ?? "", /账本里有这家宿主的真实调用/, "旧证据不能把当前坏的接线说成已连接");
    assert.doesNotMatch(actual?.detail ?? "", /；；/, "拼说明时别留双分号");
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
    const actual = entries.find((entry) => entry.name === "宿主 codex 实际连接");
    assert.match(actual?.detail ?? "", /ans host repair codex/, "实际连接那行也要指向 repair");
    assert.doesNotMatch(actual?.detail ?? "", /ans host connect codex/, "别让同一层给两个打架的下一步");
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

test("ans doctor --live：已接好的宿主现跑验证，探针失败如实报 failed", async () => {
  const { root, project, home } = makeRoots();
  const originalCwd = process.cwd();
  const keys = [
    "HOME", "USERPROFILE", "ANS_DB_PATH",
    "TAVILY_API_KEY", "EXA_API_KEY", "ANYSEARCH_API_KEY", "ANYSEARCH_ENDPOINT",
    "ANS_LLM_API_KEY", "ANS_LLM_PROVIDER", "ANS_LLM_MODEL",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) saved[key] = process.env[key];
  const lines: string[] = [];
  try {
    const connected = await runHostOperation("connect", "claude", {
      projectRoot: project,
      home,
      stdout: () => {},
      verifyIo: false,
    });
    assert.equal(connected.code, 0, "测试夹具自己要先接好");

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.ANS_DB_PATH = join(home, "anysearch.db");
    for (const key of keys.slice(3)) delete process.env[key];
    process.chdir(project);

    let spawns = 0;
    const code = await runDoctor(["--live", "--json"], {
      stdout: (line) => lines.push(line),
      verifyIo: {
        spawn: () => {
          spawns++;
          throw new Error("测试不让起子进程");
        },
      },
    });
    const payload = JSON.parse(lines.join("\n")) as DiagJson;
    const hostEntries = payload.layers.find((layer) => layer.layer === "host")?.entries ?? [];
    const actual = hostEntries.find((entry) => entry.name === "宿主 claude 实际连接");
    assert.ok(spawns >= 2, "会话层和进程层都要现跑，实际起了 " + spawns + " 次");
    assert.equal(actual?.state, "failed", actual?.detail);
    assert.equal(actual?.mode, "live");
    assert.match(actual?.detail ?? "", /本次实测/);
    assert.match(actual?.detail ?? "", /测试不让起子进程/);
    assert.equal(code, 1, "验证失败要让 doctor 退 1，不能假绿");
    assert.equal(hostEntries.filter((entry) => entry.name === "宿主 claude 实际连接").length, 1);
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
