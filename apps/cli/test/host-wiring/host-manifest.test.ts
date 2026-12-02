// 宿主清单派生：帮助、未知宿主提示、顶层帮助都从 HOSTS / listHostIds 算出来，
// 加一个宿主只改注册表。标题只存名字，位置说明由 scope + relPath 算一次。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTS, hostLocation, listHostIds } from "../../src/host-wiring/hosts.js";
import { runHost } from "../../src/commands/host.js";
import { runHostOperation, runHostStatus } from "../../src/host-wiring/run.js";
import { fixture } from "./materials.js";

const appsCli = fileURLToPath(new URL("../..", import.meta.url));

test("ans host --help 的 Hosts 段按 HOSTS 声明顺序列出每个宿主", async () => {
  const lines: string[] = [];
  const code = await runHost(["--help"], { stdout: (text) => lines.push(text) });
  assert.equal(code, 0);
  const text = lines.join("");
  let previous = -1;
  for (const id of listHostIds()) {
    const host = HOSTS[id];
    const line = `  ${id.padEnd(25)}${host.title}（${hostLocation(host)}）`;
    const at = text.indexOf(line);
    assert.ok(at > previous, `Hosts 段缺了 ${id}，或顺序跟 HOSTS 不一致：\n${text}`);
    previous = at;
  }
});

test("ans host 不带参数打印同一份清单", async () => {
  const withHelp: string[] = [];
  const withoutArgs: string[] = [];
  await runHost(["--help"], { stdout: (text) => withHelp.push(text) });
  await runHost([], { stdout: (text) => withoutArgs.push(text) });
  assert.equal(withoutArgs.join(""), withHelp.join(""));
});

test("标题只剩宿主名，位置串跟今天 claude / codebuddy 的括号内容一字不差", () => {
  for (const host of Object.values(HOSTS)) {
    assert.ok(!/[（()）]/.test(host.title), `${host.id} 的标题还带着说明：${host.title}`);
  }
  assert.equal(hostLocation(HOSTS.claude), "项目级：mcp.json + .claude/settings.json");
  assert.equal(hostLocation(HOSTS.codebuddy), "项目级：mcp.json + .codebuddy/settings.json");
});

test("未知宿主的可用列表由 listHostIds 生成", async () => {
  const f = fixture();
  const result = await runHostOperation("connect", "no-such-host", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 2);
  const text = f.lines.join("");
  for (const id of listHostIds()) assert.ok(text.includes(id), `提示里缺了 ${id}：${text}`);
});

test("preview / status 的宿主标题只有一层括号", async () => {
  const f = fixture();
  const preview = await runHostOperation("preview", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(preview.code, 0);
  const text = f.lines.join("\n");
  assert.ok(text.includes(`宿主 claude（Claude Code，${hostLocation(HOSTS.claude)}）`), text);
  assert.ok(!text.includes("（Claude Code（"), "标题套了两层括号");
  const lines: string[] = [];
  runHostStatus(["claude"], { stdout: (line) => lines.push(line), projectRoot: f.projectRoot, home: f.home });
  assert.ok(lines.join("\n").includes(`[接线] claude（Claude Code，${hostLocation(HOSTS.claude)}）`));
});

test("ans --help 顶层宿主清单同样派生", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", join(appsCli, "src/index.ts"), "--help"], {
    cwd: appsCli, encoding: "utf8", timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.ok(
    result.stdout.includes(`接入/修复/移除宿主接线（${listHostIds().join("·")}；只动自家条目）`),
    result.stdout,
  );
});
