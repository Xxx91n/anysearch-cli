// 注册表体检：一行要么有写入单元、要么不进表；unit.id 行内（跨文件）唯一。
// 两种坏数据今天都不会响：没有写入单元的行在 connect 里落进幂等分支被读成绿；
// unit.id 重名在接线操作日志的扁平 units 表里互相覆盖冲突基线。这里钉的是数据集
// 本身，以及坏数据在 connect / doctor 上都不能报成「做完了」。
// 断言主要看退出码和磁盘字节；「这一行没有可写单元」「不打印幂等」两句是验收
// 要求的原话，不是随手钉的散文。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WIRED_HOSTS } from "@anysearch-cli/plugin/host-catalog";
import { HOSTS, type HostDef } from "../../src/host-wiring/hosts.js";
import { wiringRoot } from "../../src/host-wiring/journal.js";
import { produceHost } from "../../src/commands/doctor/host.js";
import { runHostStatus, runHostStatusLive } from "../../src/host-wiring/run.js";
import { runHost } from "../../src/commands/host.js";
import { runHostOperation } from "./run-without-probes.js";
import { fixture } from "./materials.js";
import { observeCredentialReads } from "./credential-read-spy.js";

const MCP_CANDIDATE = { command: "ans-mcp", args: [], env: {} };

/** 无单元行：注册表里有这一行，但没有一个写入单元。 */
const NO_UNIT_ROW: HostDef = { id: "no-unit-row", title: "无单元行", tier: "wired", todoAfterConnect: [], files: [] };

/** 重名行：两个文件各写一个同 id 的单元。 */
const DUPLICATE_ROW: HostDef = {
  id: "duplicate-row",
  title: "重名行",
  tier: "wired",
  todoAfterConnect: [],
  files: [
    {
      scope: "project", relPath: "a.json", format: "jsonc",
      units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: MCP_CANDIDATE }],
    },
    {
      scope: "project", relPath: "b.json", format: "jsonc",
      units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: MCP_CANDIDATE }],
    },
  ],
};

/** 同一个文件里重名：跟跨文件一样是坏数据，报告别写成「a.json 和 a.json」。 */
const DUPLICATE_SAME_FILE_ROW: HostDef = {
  id: "duplicate-same-file-row",
  title: "同文件重名行",
  tier: "wired",
  todoAfterConnect: [],
  files: [
    {
      scope: "project", relPath: "a.json", format: "jsonc",
      units: [
        { type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: MCP_CANDIDATE },
        { type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "other"], candidate: MCP_CANDIDATE },
      ],
    },
  ],
};

test("wired 宿主和 plugin 的钩子模板一一对应", () => {
  const wired = Object.values(HOSTS).filter((host) => host.tier === "wired").map((host) => host.id).sort();
  assert.deepEqual(wired, [...WIRED_HOSTS].sort(),
    "wired 宿主必须在 host-catalog 里有钩子数据，否则模板会漏一家");
});

test("每个宿主行都有写入单元（空 files 的行不进表）", () => {
  for (const host of Object.values(HOSTS)) {
    const units = host.files.flatMap((file) => file.units);
    assert.ok(units.length > 0, `宿主 ${host.id} 这一行没有写入单元，进表就会假绿`);
  }
});

test("每个宿主行内 unit.id 跨文件不重复", () => {
  for (const host of Object.values(HOSTS)) {
    const seen = new Map<string, string>();
    for (const file of host.files) {
      for (const unit of file.units) {
        const first = seen.get(unit.id);
        assert.equal(first, undefined, `宿主 ${host.id} 的 unit.id 重复：${unit.id}（${first} / ${file.relPath}）`);
        seen.set(unit.id, file.relPath);
      }
    }
  }
});

// Claude Code 只自动加载项目根的 .mcp.json（#796，真机 2.1.251 的 init 事件实证）。
// 改回 mcp.json 就等于写进没人读的文件还说成功。
test("claude 写项目 MCP 的文件是 .mcp.json", () => {
  const file = HOSTS.claude.files.find((entry) => entry.units.some((unit) => unit.id === "mcp:anysearch"));
  assert.ok(file, "claude 没有 MCP 写入单元");
  assert.equal(file.relPath, ".mcp.json");
});

test("没有写入单元的宿主：connect 退 1，说清原因，不写文件", async (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  const result = await runHostOperation("connect", NO_UNIT_ROW.id, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(text.includes("这一行没有可写单元"), text);
  assert.ok(!text.includes("幂等"), "不拿幂等话术冒充做完");
  assert.deepEqual(readdirSync(f.projectRoot), [], "项目目录里一个文件都没写");
  assert.deepEqual(readdirSync(f.home), [], "用户目录里也没有写");
  assert.ok(!existsSync(wiringRoot("project", f.projectRoot, f.home)), "日志也不落");
});

test("没有写入单元的宿主 --json：仍给一份文档，exitCode 1，人话走 stderr", async (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  const docs: string[] = [];
  const errs: string[] = [];
  const result = await runHostOperation("connect", NO_UNIT_ROW.id, {
    stdout: (text) => docs.push(text),
    stderr: (text) => errs.push(text),
    projectRoot: f.projectRoot,
    home: f.home,
    json: true,
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(docs.join(""));
  assert.equal(doc.exitCode, 1);
  assert.equal(doc.host, NO_UNIT_ROW.id);
  assert.ok(errs.join("").includes("这一行没有可写单元"), "原因在人话里说清");
});

test("没有写入单元的宿主：doctor 不报「配置在位，和候选一致」", (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  const entries = produceHost({
    cwd: f.projectRoot, configHome: f.home, env: {}, db: { path: join(f.home, "anysearch.db") },
  });
  const config = entries.find((entry) => entry.name === `宿主 ${NO_UNIT_ROW.id} 配置`);
  assert.equal(config?.state, "failed", config?.detail);
  assert.ok((config?.detail ?? "").includes("这一行没有可写单元"), config?.detail);
  assert.ok(!(config?.detail ?? "").includes("配置在位"), "不再报配置在位");
  const actual = entries.find((entry) => entry.name === `宿主 ${NO_UNIT_ROW.id} 实际连接`);
  assert.equal(actual?.state, "unchecked", actual?.detail);
  assert.match(actual?.detail ?? "", /配置没接好/, "实际连接也要说清为什么没验");
  assert.equal(entries.find((entry) => entry.name === "宿主 claude 配置")?.state, "unconfigured", "别的宿主照旧");
});

test("unit.id 重名的宿主：connect 退 1，点名重复的 id，不写文件", async (t) => {
  for (const row of [DUPLICATE_ROW, DUPLICATE_SAME_FILE_ROW]) {
    const f = fixture();
    HOSTS[row.id] = row;
    t.after(() => { delete HOSTS[row.id]; });
    const result = await runHostOperation("connect", row.id, {
      stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    });
    assert.equal(result.code, 1, row.id);
    const text = f.lines.join("\n");
    assert.ok(text.includes(`宿主 ${row.id}`), `点名是哪个宿主：${text}`);
    assert.ok(text.includes("mcp:anysearch"), `点名重复的 unit.id：${text}`);
    for (const file of row.files) {
      assert.ok(!existsSync(join(f.projectRoot, file.relPath)), `${row.id}：${file.relPath} 一个字节都没写`);
    }
  }
});

test("status 默认和 --live 都拦注册表坏行，JSON 单独报 registryProblem", async (t) => {
  for (const row of [NO_UNIT_ROW, DUPLICATE_ROW, DUPLICATE_SAME_FILE_ROW]) {
    const f = fixture();
    HOSTS[row.id] = row;
    t.after(() => { delete HOSTS[row.id]; });
    const out: string[] = [];
    const err: string[] = [];
    const offline = runHostStatus([row.id], {
      stdout: (text) => out.push(text), stderr: (text) => err.push(text),
      projectRoot: f.projectRoot, home: f.home, json: true, env: {},
    });
    assert.equal(offline.code, 1, row.id);
    const doc = JSON.parse(out.join("")) as {
      registryProblem?: string;
      wiring: { hosts: Array<{ registryProblem?: string; conflict: boolean }> };
      files: unknown[];
    };
    assert.match(doc.registryProblem ?? "", new RegExp(row.id), "顶层字段点名坏行");
    assert.match(doc.wiring.hosts[0].registryProblem ?? "", new RegExp(row.id), "按宿主也能分开");
    assert.equal(doc.wiring.hosts[0].conflict, false, "注册表坏数据不混进配置冲突");
    assert.deepEqual(doc.files, [], "坏行不算计划");
    assert.ok(!err.join("").includes("在位（内容就是想要的）"), "不打印干净结论");

    let probes = 0;
    const liveOut: string[] = [];
    const live = await runHostStatusLive([row.id], {
      stdout: (text) => liveOut.push(text), stderr: () => {},
      projectRoot: f.projectRoot, home: f.home, json: true, env: {},
      verifyIo: { spawn: () => { probes++; throw new Error("坏行不该跑探针"); } },
    });
    assert.equal(live.code, 1, row.id);
    assert.equal(probes, 0, "坏行在实测前拦住");
    assert.match(JSON.parse(liveOut.join("")).registryProblem, new RegExp(row.id));
  }
});

test("status --live 遇坏行整批不跑探针，健康宿主也说清为什么没跑", async (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  let probes = 0;
  const result = await runHostStatusLive(["claude", NO_UNIT_ROW.id], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
    verifyIo: { spawn: () => { probes++; throw new Error("坏行不该让探针起跑"); } },
  });
  assert.equal(result.code, 1);
  assert.equal(probes, 0, "任何实测前先拦整批坏行");
  const healthy = result.report?.hosts.find((entry) => entry.host === "claude")?.verification;
  assert.equal(healthy?.state, "unchecked");
  assert.match(healthy?.detail ?? "", /同一批里有注册表坏行/);
  assert.equal(result.report?.hosts.find((entry) => entry.host === NO_UNIT_ROW.id)?.verification?.state, "unchecked");
});

test("status --live 遇坏行不读凭据，命令层也认 --live", async (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  mkdirSync(join(f.home, ".ans"), { recursive: true });
  writeFileSync(join(f.home, ".ans/credentials.json"), "{}\n", "utf8");
  const reads = observeCredentialReads(t);

  const out: string[] = [];
  const err: string[] = [];
  const code = await runHost(["status", NO_UNIT_ROW.id, "--live", "--json", "--project", f.projectRoot], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(code, 1, err.join(""));
  assert.equal(reads.filter((path) => path.endsWith("credentials.json")).length, 0, "注册表坏行在读凭据前停下");
  assert.match(JSON.parse(out.join("")).registryProblem, new RegExp(NO_UNIT_ROW.id));
  assert.ok(!err.join("").includes("不认识的参数 --live"), "命令层接受 --live");
});
