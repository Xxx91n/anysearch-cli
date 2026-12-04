// 整文件单元（instruction 规则档）：整份文件就是我们的，add / unchanged /
// replace / conflict 跟普通单元一样可靠；markdown 是纯文本，不解析；CRLF 不能被
// 判成用户改过。这里用一行假宿主打纯函数 computePlan 和真实写盘两头。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTS, hostRegistryProblem, type HostDef } from "../../src/host-wiring/hosts.js";
import { computePlan } from "../../src/host-wiring/plan.js";
import { runHostOperation } from "./run-without-probes.js";
import { runHostStatus, runHostStatusLive } from "../../src/host-wiring/run.js";
import { verifyHost } from "../../src/host-wiring/verify/index.js";
import { readJournal, wiringRoot } from "../../src/host-wiring/journal.js";
import { fixture } from "./materials.js";

const ROW_ID = "whole-file-fixture";
const REL_PATH = "skills/ans/SKILL.md";
const CANDIDATE = "# ans\n\n用 `ans search --json` 查事实。\n";

function row(candidate = CANDIDATE): HostDef {
  return {
    id: ROW_ID,
    title: "整文件测试宿主",
    tier: "instruction",
    todoAfterConnect: [],
    files: [{
      scope: "project", relPath: REL_PATH, format: "markdown",
      units: [{ type: "whole-file", id: "skill:ans", candidate }],
    }],
  };
}

function plan(f: { projectRoot: string; home: string }, host = row()) {
  return computePlan(host, "connect", { projectRoot: f.projectRoot, home: f.home, env: {} });
}

function targetPath(f: { projectRoot: string }): string {
  return join(f.projectRoot, REL_PATH);
}

function writeTarget(f: { projectRoot: string }, text: string): void {
  mkdirSync(join(f.projectRoot, "skills/ans"), { recursive: true });
  writeFileSync(targetPath(f), text, "utf8");
}

function register(t: { after: (fn: () => void) => void }, host: HostDef): void {
  HOSTS[host.id] = host;
  t.after(() => { delete HOSTS[host.id]; });
}

test("整文件 add：没有文件 → add，写入整份候选并通过写后验证", async (t) => {
  const f = fixture();
  register(t, row());
  assert.equal(plan(f).files[0].units[0].action, "add");

  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.equal(readFileSync(targetPath(f), "utf8"), CANDIDATE);
});

test("整文件 unchanged：文件已经是候选 → 不动，不重写", async (t) => {
  const f = fixture();
  register(t, row());
  writeTarget(f, CANDIDATE);
  assert.equal(plan(f).files[0].units[0].action, "unchanged");

  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.equal(readFileSync(targetPath(f), "utf8"), CANDIDATE);
});

test("整文件 replace：有基线且内容等于基线 → 覆盖成新候选", async (t) => {
  const f = fixture();
  // 第一次接入把旧候选写进去，同时留下基线。
  const oldRow = row("# 旧版本\n");
  register(t, oldRow);
  const first = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(first.code, 0, f.lines.join(""));

  // 换候选后再算：当前内容等于基线 → replace。
  const newRow = row(CANDIDATE);
  HOSTS[ROW_ID] = newRow;
  assert.equal(plan(f, newRow).files[0].units[0].action, "replace");
  const second = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(second.code, 0, f.lines.join(""));
  assert.equal(readFileSync(targetPath(f), "utf8"), CANDIDATE);
});

test("整文件 conflict：内容既不是候选也没基线 → 保留现场，退 1", async (t) => {
  const f = fixture();
  register(t, row());
  writeTarget(f, "# 用户手写的\n");
  assert.equal(plan(f).files[0].units[0].action, "conflict");

  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(targetPath(f), "utf8"), "# 用户手写的\n");
});

test("整文件：同内容不同行尾（CRLF）不算 modified，也不重写", async (t) => {
  const f = fixture();
  register(t, row());
  const crlf = CANDIDATE.replace(/\n/g, "\r\n");
  writeTarget(f, crlf);
  const unit = plan(f).files[0].units[0];
  assert.equal(unit.action, "unchanged");
  assert.notEqual(unit.action, "conflict");

  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.equal(readFileSync(targetPath(f), "utf8"), crlf, "内容没变就不该重写，行尾保留");
});

test("整文件：markdown 不解析，坏 TOML 也不会被判 unsafe", async (t) => {
  const f = fixture();
  register(t, row());
  writeTarget(f, "key = [\n这不是 TOML，也不是 JSON\n");
  const file = plan(f).files[0];
  assert.equal(file.unsafe, undefined, "markdown 不该走 TOML 解析");
  assert.notEqual(file.units[0].action, "blocked");
  assert.equal(file.units[0].action, "conflict");
});

test("整文件 remove 不假装成功：文件在就 blocked，文件不在就幂等", async (t) => {
  const f = fixture();
  const host = row();
  register(t, host);
  const absent = computePlan(host, "remove", { projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(absent.files[0].units[0].action, "n/a");

  writeTarget(f, "# 用户手写的\n");
  const present = computePlan(host, "remove", { projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(present.files[0].units[0].action, "blocked");
  const result = await runHostOperation("remove", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(targetPath(f), "utf8"), "# 用户手写的\n");
});

test("注册表：整文件单元只能配 markdown，markdown 也只能放整文件单元", async (t) => {
  const f = fixture();
  const wholeFileInJsonc: HostDef = {
    ...row(),
    id: "whole-file-in-jsonc",
    tier: "wired",
    files: [{
      scope: "project", relPath: "skills/ans/SKILL.md", format: "jsonc",
      units: [{ type: "whole-file", id: "skill:ans", candidate: CANDIDATE }],
    }],
  };
  assert.match(hostRegistryProblem(wholeFileInJsonc, {}) ?? "", /整文件单元只能放 markdown/);

  const jsonKeyInMarkdown: HostDef = {
    ...row(),
    id: "json-key-in-markdown",
    files: [{
      scope: "project", relPath: "skills/ans/SKILL.md", format: "markdown",
      units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: {} }],
    }],
  };
  assert.match(hostRegistryProblem(jsonKeyInMarkdown, {}) ?? "", /markdown 文件也只能放整文件单元/);

  const twoWholeFiles: HostDef = {
    ...row(),
    id: "two-whole-files",
    files: [{
      scope: "project", relPath: "skills/ans/SKILL.md", format: "markdown",
      units: [
        { type: "whole-file", id: "skill:one", candidate: CANDIDATE },
        { type: "whole-file", id: "skill:two", candidate: CANDIDATE },
      ],
    }],
  };
  assert.match(hostRegistryProblem(twoWholeFiles, {}) ?? "", /只能有一个整文件单元/);

  const instructionWithJsonc: HostDef = {
    ...row(),
    id: "instruction-with-jsonc",
    files: [{
      scope: "project", relPath: "config.json", format: "jsonc",
      units: [{ type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: {} }],
    }],
  };
  assert.match(hostRegistryProblem(instructionWithJsonc, {}) ?? "", /instruction 宿主只能落 markdown/);

  const instructionWithTwoFiles: HostDef = {
    ...row(),
    id: "instruction-with-two-files",
    files: [
      row().files[0],
      { ...row().files[0], relPath: "skills/ans/other.md" },
    ],
  };
  assert.match(hostRegistryProblem(instructionWithTwoFiles, {}) ?? "", /instruction 宿主只能落一份规则档/);

  register(t, wholeFileInJsonc);
  const result = await runHostOperation("connect", wholeFileInJsonc.id, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 1);
  assert.ok(!existsSync(targetPath(f)), "注册表坏了就不该写任何文件");
});

test("现有 wired 宿主没有改成整文件（没有 markdown 文件）", () => {
  for (const host of Object.values(HOSTS)) {
    if (host.tier !== "wired") continue;
    for (const file of host.files) {
      assert.notEqual(file.format, "markdown", `${host.id} 不该有整文件`);
      for (const unit of file.units) {
        assert.notEqual(unit.type, "whole-file", `${host.id} 不该有整文件单元`);
      }
    }
  }
});

test("instruction 宿主跑 session 档会说明跳过，而不是一声不响", async (t) => {
  const f = fixture();
  register(t, row());
  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "session",
    verifyIo: { productRoot: "not-used" },
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.match(f.lines.join(""), /跳过探测/);
});

test("instruction 宿主跑 deep 档也只打印一次跳过，不起进程层", async (t) => {
  const f = fixture();
  register(t, row());
  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "deep",
    verifyIo: { productRoot: "not-used" },
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.match(f.lines.join(""), /跳过探测/);
  assert.doesNotMatch(f.lines.join(""), /进程层/);
});

test("status --live 对 instruction 宿主说跳过，不说「没有可验证的接线层」", async (t) => {
  const f = fixture();
  register(t, row());
  const result = await runHostStatusLive([ROW_ID], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {}, verifyIo: { productRoot: "not-used" },
  });
  assert.equal(result.code, 0);
  const block = result.report?.hosts[0].verification;
  assert.equal(block?.state, "unchecked");
  assert.match(block?.detail ?? "", /跳过探测|instruction/);
});

test("connect 后离线 status 也记得跳过原因", async (t) => {
  const f = fixture();
  register(t, row());
  await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "session",
    verifyIo: { productRoot: "not-used" },
  });
  const result = runHostStatus([ROW_ID], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.code, 0);
  assert.match(result.report?.hosts[0].verification?.detail ?? "", /跳过探测|instruction/);
});

test("跳过原因落盘：journal 有 skipped，没有空 checks", async (t) => {
  const f = fixture();
  register(t, row());
  await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "session",
    verifyIo: { productRoot: "not-used" },
  });
  const entries = readJournal(wiringRoot("project", f.projectRoot, f.home)).entries
    .filter((entry) => entry.host === ROW_ID && entry.skipped);
  assert.ok(entries.length > 0, "journal 里应有跳过原因");
  assert.ok(!("checks" in entries[entries.length - 1]!), "没跑的层不写 checks 字段");
});

test("instruction 宿主不跑任何探测层，不会记假失败", async (t) => {
  const host = row();
  register(t, host);
  const result = await verifyHost(host.id, "project", ["session", "process"], { productRoot: "not-used" });
  assert.deepEqual(result.checks, []);
});

test("写后验证用同一份 canonical：候选本身带 CRLF 也能通过", async (t) => {
  const f = fixture();
  const crlfCandidate = CANDIDATE.replace(/\n/g, "\r\n");
  register(t, row(crlfCandidate));
  const result = await runHostOperation("connect", ROW_ID, {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(result.code, 0, f.lines.join(""));
  assert.ok(existsSync(targetPath(f)));
  assert.equal(readFileSync(targetPath(f), "utf8"), crlfCandidate);
});
