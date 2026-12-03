// 注册表体检：一行要么有写入单元、要么不进表；unit.id 行内（跨文件）唯一。
// 两种坏数据今天都不会响：没有写入单元的行在 connect 里落进幂等分支被读成绿；
// unit.id 重名在接线操作日志的扁平 units 表里互相覆盖冲突基线。这里钉的是数据集
// 本身，以及坏数据在 connect / doctor 上都不能报成「做完了」。
// 断言主要看退出码和磁盘字节；「这一行没有可写单元」「不打印幂等」两句是票面
// 点名的原话（#809 验收），不是随手钉的散文。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOSTS, type HostDef } from "../../src/host-wiring/hosts.js";
import { wiringRoot } from "../../src/host-wiring/journal.js";
import { produceHost } from "../../src/commands/doctor/host.js";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { fixture } from "./materials.js";

const MCP_CANDIDATE = { command: "ans-mcp", args: [], env: {} };

/** 无单元行：注册表里有这一行，但没有一个写入单元。 */
const NO_UNIT_ROW: HostDef = { id: "no-unit-row", title: "无单元行", todoAfterConnect: [], files: [] };

/** 重名行：两个文件各写一个同 id 的单元。 */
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

/** 同一个文件里重名：跟跨文件一样是坏数据，报告别写成「a.json 和 a.json」。 */
const DUPLICATE_SAME_FILE_ROW: HostDef = {
  id: "duplicate-same-file-row",
  title: "同文件重名行",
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
  const entries = produceHost({ cwd: f.projectRoot, configHome: f.home });
  const config = entries.find((entry) => entry.name === `宿主 ${NO_UNIT_ROW.id} 配置`);
  assert.equal(config?.state, "failed", config?.detail);
  assert.ok((config?.detail ?? "").includes("这一行没有可写单元"), config?.detail);
  assert.ok(!(config?.detail ?? "").includes("配置在位"), "不再报配置在位");
  assert.ok(!entries.some((entry) => entry.name === `宿主 ${NO_UNIT_ROW.id} 待信任`), "没接上线就没有待信任");
  assert.equal(entries.find((entry) => entry.name === "宿主 claude 配置")?.state, "unconfigured", "别的宿主照旧");
});

test("没有写入单元的宿主：status 退 1，接线层给出原因", (t) => {
  const f = fixture();
  HOSTS[NO_UNIT_ROW.id] = NO_UNIT_ROW;
  t.after(() => { delete HOSTS[NO_UNIT_ROW.id]; });
  const result = runHostStatus([NO_UNIT_ROW.id], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(text.includes("这一行没有可写单元"), text);
  assert.equal(result.report?.wiring.hosts[0].conflict, true);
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
