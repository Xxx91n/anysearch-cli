// 注册表体检：一行要么有可写单元、要么不进表；unit.id 行内（跨文件）唯一。
// 两种坏数据今天都不会响：空 files 在 connect 里落进幂等分支被读成绿；unit.id
// 重名在 journal 的扁平 units map 里互相覆盖基线。这里钉的是数据集本身，以及
// 坏数据在 connect / doctor 上都不能报成「做完了」。
// 断言只看退出码、磁盘字节和报告的行。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOSTS, type HostDef } from "../../src/host-wiring/hosts.js";
import { wiringRoot } from "../../src/host-wiring/journal.js";
import { produceHost } from "../../src/commands/doctor/host.js";
import { runHostOperation } from "./run-without-probes.js";
import { fixture } from "./materials.js";

const MCP_CANDIDATE = { command: "ans-mcp", args: [], env: {} };

/** 空行：注册表里有这一行，但没有一个可写单元。 */
const EMPTY_ROW: HostDef = { id: "empty-row", title: "空行", todoAfterConnect: [], files: [] };

/** 重名行：两个文件各写一个同 id 的单元，journal 里会互相盖掉基线。 */
const DUPLICATE_ROW: HostDef = {
  id: "duplicate-row",
  title: "重名行",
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

test("每个宿主行都有可写单元（空 files 的行不进表）", () => {
  for (const host of Object.values(HOSTS)) {
    const units = host.files.flatMap((file) => file.units);
    assert.ok(units.length > 0, `宿主 ${host.id} 这一行没有可写单元，进表就会假绿`);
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

test("空 files 的宿主：connect 退 1，说清这一行没有可写单元，不写文件", async (t) => {
  const f = fixture();
  HOSTS[EMPTY_ROW.id] = EMPTY_ROW;
  t.after(() => { delete HOSTS[EMPTY_ROW.id]; });
  const result = await runHostOperation("connect", EMPTY_ROW.id, {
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

test("空 files 的宿主 --json：仍给一份文档，exitCode 1，人话走 stderr", async (t) => {
  const f = fixture();
  HOSTS[EMPTY_ROW.id] = EMPTY_ROW;
  t.after(() => { delete HOSTS[EMPTY_ROW.id]; });
  const docs: string[] = [];
  const errs: string[] = [];
  const result = await runHostOperation("connect", EMPTY_ROW.id, {
    stdout: (text) => docs.push(text),
    stderr: (text) => errs.push(text),
    projectRoot: f.projectRoot,
    home: f.home,
    json: true,
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(docs.join(""));
  assert.equal(doc.exitCode, 1);
  assert.equal(doc.host, EMPTY_ROW.id);
  assert.ok(errs.join("").includes("这一行没有可写单元"), "原因在人话里说清");
});

test("空 files 的宿主：doctor 不报「配置在位，和候选一致」", (t) => {
  const f = fixture();
  HOSTS[EMPTY_ROW.id] = EMPTY_ROW;
  t.after(() => { delete HOSTS[EMPTY_ROW.id]; });
  const entries = produceHost({ cwd: f.projectRoot, configHome: f.home });
  const config = entries.find((entry) => entry.name === `宿主 ${EMPTY_ROW.id} 配置`);
  assert.equal(config?.state, "failed", config?.detail);
  assert.ok((config?.detail ?? "").includes("这一行没有可写单元"), config?.detail);
  assert.ok(!(config?.detail ?? "").includes("配置在位"), "不再报配置在位");
  assert.ok(!entries.some((entry) => entry.name === `宿主 ${EMPTY_ROW.id} 待信任`), "没接上线就没有待信任");
  assert.equal(entries.find((entry) => entry.name === "宿主 claude 配置")?.state, "unconfigured", "别的宿主照旧");
});

test("unit.id 重名的宿主：connect 退 1，点名重复的 id，不写文件", async (t) => {
  const f = fixture();
  HOSTS[DUPLICATE_ROW.id] = DUPLICATE_ROW;
  t.after(() => { delete HOSTS[DUPLICATE_ROW.id]; });
  const result = await runHostOperation("connect", DUPLICATE_ROW.id, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(text.includes(DUPLICATE_ROW.id), "点名是哪个宿主");
  assert.ok(text.includes("mcp:anysearch"), "点名重复的 unit.id");
  assert.ok(!existsSync(join(f.projectRoot, "a.json")), "a.json 一个字节都没写");
  assert.ok(!existsSync(join(f.projectRoot, "b.json")), "b.json 一个字节都没写");
});
