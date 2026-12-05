// 宿主清单派生：帮助、未知宿主提示、顶层帮助都从 HOSTS / listHostIds 算出来，
// 加一个宿主只改注册表。断言读 CLI 自己打印的字，不直接调内部渲染函数。
// 位置串钉成一段 golden：今天四个宿主的输出逐字不变，加宿主就是改这段字。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTS, listHostIds } from "../../src/host-wiring/hosts.js";
import { runHost } from "../../src/commands/host.js";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { fixture } from "./materials.js";

const appsCli = fileURLToPath(new URL("../..", import.meta.url));

const HOSTS_SECTION = [
  "  claude                   Claude Code（项目级：.mcp.json + .claude/settings.json）",
  "  codebuddy                CodeBuddy Code（项目级：mcp.json + .codebuddy/settings.json）",
  "  codex                    Codex CLI（用户级：~/.codex/config.toml）",
  "  antigravity              Antigravity CLI（用户级：~/.gemini/antigravity-cli/hooks.json）",
  "  windsurf                 WindSurf（用户级：~/.windsurf/skills/ans/SKILL.md）",
  "  kiro                     Kiro（用户级：~/.kiro/skills/ans/SKILL.md）",
].join("\n");

async function hostHelp(env: NodeJS.ProcessEnv = {}): Promise<string> {
  const lines: string[] = [];
  const code = await runHost(["--help"], { stdout: (text) => lines.push(text), env });
  assert.equal(code, 0);
  return lines.join("");
}

test("ans host --help 的 Hosts 段跟今天逐字一致", async () => {
  const text = await hostHelp();
  assert.ok(text.includes(`Hosts:\n${HOSTS_SECTION}\n\nOptions:`), text);
});

test("ans host 不带参数打印同一份清单", async () => {
  const lines: string[] = [];
  const code = await runHost([], { stdout: (text) => lines.push(text), env: {} });
  assert.equal(code, 0);
  assert.equal(lines.join(""), await hostHelp());
});

test("Codex 位置说明认 CODEX_HOME，没设时显示 ~/.codex", async () => {
  const withEnv = await hostHelp({ CODEX_HOME: "/tmp/codex" });
  assert.ok(withEnv.includes("Codex CLI（用户级：$CODEX_HOME/config.toml）"), withEnv);
  const fallback = await hostHelp({});
  assert.ok(fallback.includes("Codex CLI（用户级：~/.codex/config.toml）"), fallback);
  const empty = await hostHelp({ CODEX_HOME: "" });
  assert.ok(empty.includes("Codex CLI（用户级：~/.codex/config.toml）"), empty);
});

test("Hosts 段按 HOSTS 声明顺序列出每个宿主", async () => {
  const text = await hostHelp();
  const section = text.slice(text.indexOf("Hosts:"), text.indexOf("Options:"));
  let previous = -1;
  for (const id of listHostIds()) {
    const at = section.indexOf(`  ${id}`);
    assert.ok(at > previous, `Hosts 段缺了 ${id}，或顺序跟 HOSTS 不一致：\n${section}`);
    assert.ok(section.includes(HOSTS[id].title), `缺了 ${id} 的标题 ${HOSTS[id].title}`);
    previous = at;
  }
});

test("标题只剩宿主名", () => {
  for (const host of Object.values(HOSTS)) {
    assert.ok(!/[（()）]/.test(host.title), `${host.id} 的标题还带着说明：${host.title}`);
  }
});

test("未知宿主的可用列表由 listHostIds 生成", async () => {
  const f = fixture();
  const errs: string[] = [];
  const result = await runHostOperation("connect", "no-such-host", {
    stdout: f.out, stderr: (t) => errs.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 2);
  const text = errs.join("");
  for (const id of listHostIds()) assert.ok(text.includes(id), `提示里缺了 ${id}：${text}`);
  assert.equal(f.lines.length, 0, "用法错不进 stdout");
});

test("preview / status 的宿主标题只有一层括号", async () => {
  const f = fixture();
  const preview = await runHostOperation("preview", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(preview.code, 0);
  const text = f.lines.join("\n");
  assert.ok(text.includes("宿主 claude（Claude Code，项目级：.mcp.json + .claude/settings.json）"), text);
  assert.ok(!text.includes("（Claude Code（"), "标题套了两层括号");
  const lines: string[] = [];
  runHostStatus(["claude"], { stdout: (line) => lines.push(line), projectRoot: f.projectRoot, home: f.home });
  assert.ok(lines.join("\n").includes("[接线] claude（Claude Code，项目级：.mcp.json + .claude/settings.json）"));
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
