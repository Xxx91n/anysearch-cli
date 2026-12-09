// T13：connect / repair 接装完验证（配置层 + 会话层，deep 再加进程层）。
// 只看外部行为：退出码、stdout、磁盘字节、journal 行的形状。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runHostOperation, runHostStatus, runHostStatusLive } from "../../src/host-wiring/run.js";
import { appendEntry, readJournal, wiringRoot } from "../../src/host-wiring/journal.js";
import { HOSTS, type HostDef } from "../../src/host-wiring/hosts.js";
import type { VerifyChild, VerifySpawn } from "../../src/host-wiring/verify/child.js";
import { runHost } from "../../src/commands/host.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK, type Fixture } from "./materials.js";
import { observeCredentialReads } from "./credential-read-spy.js";

class FakeChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kills: NodeJS.Signals[] = [];
  written = "";
  onWrite: ((chunk: string) => void) | undefined;
  onEnd: (() => void) | undefined;
  onKill: ((signal: NodeJS.Signals) => void) | undefined;
  private readonly closeListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];

  readonly stdin: VerifyChild["stdin"] = {
    write: (chunk: string) => {
      this.written += chunk;
      this.onWrite?.(chunk);
      return true;
    },
    end: (chunk?: string) => {
      if (chunk) this.written += chunk;
      this.onEnd?.();
    },
    on: () => this.stdin,
  };

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal ?? "SIGTERM");
    this.onKill?.(signal ?? "SIGTERM");
    return true;
  }

  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close" | "error", listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void)): unknown {
    if (event === "close") this.closeListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void);
    else this.errorListeners.push(listener as (error: Error) => void);
    return this;
  }

  emitClose(code: number | null): void {
    for (const listener of [...this.closeListeners]) listener(code, null);
  }

  asChild(): VerifyChild {
    return this as unknown as VerifyChild;
  }
}

function spawnStub(script: (child: FakeChild) => void): { spawn: VerifySpawn; children: FakeChild[] } {
  const children: FakeChild[] = [];
  return {
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      script(child);
      return child.asChild();
    },
    children,
  };
}

function closeSoon(child: FakeChild, code: number | null): void {
  setImmediate(() => child.emitClose(code));
}

/** 宿主 hook 的录制回包：stdin 收完就吐信封、退出。 */
function sessionResponder(stdout: string, stderr = "", code: number | null = 0) {
  return (child: FakeChild) => {
    child.onEnd = () => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      closeSoon(child, code);
    };
  };
}

/** MCP：initialize 回包后 tools/list 回给定名单。 */
function mcpResponder(names: string[]) {
  return (child: FakeChild) => {
    child.onWrite = (chunk) => {
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number; method?: string };
        if (message.method === "initialize") {
          queueMicrotask(() => child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "anysearch", version: "0" },
            },
          }) + "\n"));
        } else if (message.method === "tools/list") {
          queueMicrotask(() => child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: names.map((name) => ({ name, description: "", inputSchema: { type: "object" } })) },
          }) + "\n"));
        }
      }
    };
    child.onKill = () => closeSoon(child, 0);
  };
}

const CLAUDE_ENVELOPE = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    additionalContext: "[anysearch] project index unavailable",
  },
});

const ALL_TOOLS = ["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"];

function prepared(): Fixture {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  return f;
}

function lastEntry(f: Fixture) {
  const { entries } = readJournal(wiringRoot("project", f.projectRoot, f.home));
  return entries[entries.length - 1];
}

test("connect 默认跑会话层：结论和 provenance 进 journal，也印在成功文案里", async () => {
  const f = prepared();
  const { spawn } = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: { spawn },
  });
  const text = f.lines.join("\n");
  assert.equal(result.code, 0, text);
  assert.match(text, /会话层（\d+ms）/, "成功文案印验证结论");
  assert.match(text, /来源：.*per-platform-verification/, "成功文案印 provenance");

  const entry = lastEntry(f);
  assert.equal(entry.status, "done");
  assert.equal(entry.checks?.length, 1);
  assert.equal(entry.checks?.[0].layer, "session");
  assert.equal(entry.checks?.[0].state, "ok", entry.checks?.[0].detail);
  assert.match(entry.checks?.[0].provenance ?? "", /per-platform-verification/);
});

test("--verify=config：不跑探针，journal 里没有 checks", async () => {
  const f = prepared();
  const spawn: VerifySpawn = () => {
    throw new Error("--verify=config 不该起探针");
  };
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config", verifyIo: { spawn },
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!f.lines.join("\n").includes("装完验证"), "不打印没跑的层");
  assert.ok(!("checks" in lastEntry(f)), "账本里不写 checks");
});

test("会话层 failed：退 1，但 entry.status 仍是 done（不参与恢复判定）", async () => {
  const f = prepared();
  const { spawn } = spawnStub(sessionResponder(""));
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: { spawn },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /!\s+会话层（\d+ms）\n\s+stdout 是空的/);
  const entry = lastEntry(f);
  assert.equal(entry.status, "done", "配置层写成了，会话层失败不改 status");
  assert.equal(entry.checks?.[0].state, "failed");
});

test("--verify=deep：会话层再加进程层，顺序固定", async () => {
  const f = prepared();
  const session = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const mcp = spawnStub(mcpResponder(ALL_TOOLS));
  const spawn: VerifySpawn = (command, args, options) =>
    args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : session.spawn(command, args, options);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "deep", verifyIo: { spawn },
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const checks = lastEntry(f).checks ?? [];
  assert.deepEqual(checks.map((check) => check.layer), ["session", "process"]);
  assert.ok(checks.every((check) => check.state === "ok"));
});

test("幂等 repair 只重跑探测：文件一个字节不动，checks 另记一条 done", async () => {
  const f = prepared();
  const failing = spawnStub(sessionResponder(""));
  const first = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: { spawn: failing.spawn },
  });
  assert.equal(first.code, 1, "会话层失败要退 1");

  const beforeMcp = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const beforeSettings = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  f.lines.length = 0;

  const healthy = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const repaired = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: { spawn: healthy.spawn },
  });
  assert.equal(repaired.code, 0, f.lines.join("\n"));
  assert.equal(healthy.children.length, 1, "repair 重跑了探针");
  assert.match(f.lines.join("\n"), /没有需要改动的条目（幂等）/);
  assert.match(f.lines.join("\n"), /会话层（\d+ms）/);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), beforeMcp);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), beforeSettings);

  const entry = lastEntry(f);
  assert.equal(entry.status, "done");
  assert.equal(entry.files.length, 0, "只记验证，不重写文件记录");
  assert.equal(entry.checks?.[0].state, "ok");
});

test("--verify 重复出现时后者覆盖：deep 在前、config 在后，不跑探针", async () => {
  const f = prepared();
  const code = await runHost([
    "connect", "claude", "--project", f.projectRoot, "--verify=deep", "--verify=config",
  ], { stdout: (text) => f.lines.push(text), stderr: () => {}, projectRoot: f.projectRoot });
  assert.equal(code, 0, f.lines.join("\n"));
  assert.ok(!("checks" in lastEntry(f)), "最后一个档位是 config，账本里没有 checks");
});

test("探针还没跑完，done 记录已经落盘：不会把写完的配置误报成中断", async () => {
  const f = prepared();
  const spawned = Promise.withResolvers<void>();
  const pending = runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    verifyIo: {
      spawn: () => {
        spawned.resolve();
        return new FakeChild().asChild(); // 永不退出、永不回包
      },
      timeoutMs: 50,
      killGraceMs: 5,
    },
  });
  await spawned.promise;
  const entry = lastEntry(f);
  assert.equal(entry.status, "done", "配置写完了就先记 done");
  assert.ok(!("checks" in entry), "探针结论还没出来");
  assert.equal((await pending).code, 1);
});

test("探测超时：退 1，结论记 failed，entry 仍是 done", async () => {
  const f = prepared();
  const { spawn } = spawnStub(() => { /* 永不退出，也不回包 */ });
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    verifyIo: { spawn, timeoutMs: 20, killGraceMs: 5 },
  });
  assert.equal(result.code, 1);
  const entry = lastEntry(f);
  assert.equal(entry.checks?.[0].state, "failed");
  assert.match(entry.checks?.[0].detail ?? "", /20ms 内没有退出/);
  assert.equal(entry.status, "done");
});

test("--verify=deep 的进程层失败：退 1，配置层的 done 不变", async () => {
  const f = prepared();
  const session = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const mcp = spawnStub(mcpResponder(["search_web", "ans_chat", "recall_memory"]));
  const spawn: VerifySpawn = (command, args, options) =>
    args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : session.spawn(command, args, options);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "deep", verifyIo: { spawn },
  });
  assert.equal(result.code, 1);
  const entry = lastEntry(f);
  assert.equal(entry.checks?.find((check) => check.layer === "process")?.state, "failed");
  assert.equal(entry.status, "done");
});

test("repair 续收 remove 时显式带 --verify：说清跳过，不冒充验过", async () => {
  const f = prepared();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-remove-interrupted", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });
  const result = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "deep", verifyIo: false,
  });
  assert.match(f.lines.join("\n"), /跳过探测/);
  assert.ok(!("checks" in lastEntry(f)));
});

test("--verify 只认 connect / repair，也不能跟 --dry-run 一起用", async () => {
  const errs: string[] = [];
  const opts = { stdout: () => {}, stderr: (text: string) => errs.push(text) };
  assert.equal(await runHost(["connect", "claude", "--verify=bogus"], opts), 2);
  assert.match(errs.join(""), /config \/ session \/ deep/);
  assert.equal(await runHost(["remove", "claude", "--verify=deep"], opts), 2);
  assert.match(errs.join(""), /只有 connect \/ repair 能带/);
  assert.equal(await runHost(["connect", "claude", "--verify=deep", "--dry-run"], opts), 2);
  assert.match(errs.join(""), /不能和 --dry-run 一起用/);
  assert.equal(await runHost(["connect", "claude", "--live"], opts), 2);
  assert.match(errs.join(""), /--live 只支持 status/);
  assert.equal(await runHost(["connct", "claude", "--verify=deep"], opts), 2);
  assert.match(errs.join(""), /不认识的子命令 connct/, "未知子命令优先于 --verify 报");
  assert.equal(await runHost(["connct", "claude", "--verify=deep", "--dry-run"], opts), 2);
  assert.match(errs.join(""), /不认识的子命令 connct/, "未知子命令优先于组合错误");
});

test("--verify 的空格形式会吞掉值，末尾缺值退 2", async () => {
  const f = prepared();
  const codes: number[] = [];
  const code = await runHost([
    "connect", "claude", "--project", f.projectRoot, "--verify", "config",
  ], { stdout: (text) => f.lines.push(text), stderr: () => {}, projectRoot: f.projectRoot });
  codes.push(code);
  assert.equal(code, 0, f.lines.join("\n"));
  assert.ok(!("checks" in lastEntry(f)), "空格形式也认成 config");

  const errs: string[] = [];
  codes.push(await runHost(["connect", "claude", "--verify"], {
    stdout: () => {}, stderr: (text: string) => errs.push(text),
  }));
  assert.equal(codes[1], 2);
  assert.match(errs.join(""), /--verify 需要 config \/ session \/ deep 之一/);
});

test("原型链上的名字不算子命令", async () => {
  const errs: string[] = [];
  for (const name of ["constructor", "toString"]) {
    const code = await runHost([name, "claude"], { stdout: () => {}, stderr: (text: string) => errs.push(text) });
    assert.equal(code, 2, name);
  }
  assert.match(errs.join(""), /不认识的子命令 constructor/);
});

test("探针目录的限制说明不会被 detail 截断吃掉", async (t) => {
  const f = prepared();
  const dirty = mkdtempSync(join(tmpdir(), "ans-dirty-"));
  t.after(() => rmSync(dirty, { recursive: true, force: true }));
  mkdirSync(join(dirty, ".git"));
  const { spawn } = spawnStub(sessionResponder("", ["1", "2", "3", "4", "5"].join("\n")));
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    verifyIo: { spawn, probeBases: [dirty] },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /注意：探针目录的祖先里有 \.git/, "限制说明单独印，不被截掉");
  assert.match(lastEntry(f).limitation ?? "", /项目身份/, "限制挂在 entry 上进 journal");
});

test("幂等 repair 带脏探针目录：限制也挂到新 entry", async (t) => {
  const f = prepared();
  const first = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false });
  assert.equal(first.code, 0);
  const dirty = mkdtempSync(join(tmpdir(), "ans-dirty-"));
  t.after(() => rmSync(dirty, { recursive: true, force: true }));
  mkdirSync(join(dirty, ".git"));
  const { spawn } = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const result = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    verifyIo: { spawn, probeBases: [dirty] },
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.match(lastEntry(f).limitation ?? "", /项目身份/, "幂等路径的 entry 也带限制");
});

test("两层都带同一条限制时，终端只印一次", async (t) => {
  const f = prepared();
  const dirty = mkdtempSync(join(tmpdir(), "ans-dirty-"));
  t.after(() => rmSync(dirty, { recursive: true, force: true }));
  mkdirSync(join(dirty, ".git"));
  const session = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const mcp = spawnStub(mcpResponder(ALL_TOOLS));
  const spawn: VerifySpawn = (command, args, options) =>
    args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : session.spawn(command, args, options);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    verify: "deep", verifyIo: { spawn, probeBases: [dirty] },
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const text = f.lines.join("\n");
  assert.equal((text.match(/注意：探针目录/g) ?? []).length, 1, "同一条限制不因两层各印一遍");
  const entry = lastEntry(f);
  assert.match(entry.limitation ?? "", /项目身份/, "限制挂在 entry 上");
  assert.ok((entry.checks ?? []).every((check) => !Object.hasOwn(check, "limitation")), "checks 里不再各存一份");
});

test("失败 detail 打到终端只留前几行，完整内容在 journal", async () => {
  const f = prepared();
  const stderr = ["line1", "line2", "line3", "line4 SECRET", "line5 SECRET"].join("\n");
  const { spawn } = spawnStub(sessionResponder("", stderr));
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: { spawn },
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.match(text, /完整内容见 journal 的 checks\.detail/);
  assert.ok(!text.includes("line5 SECRET"), "终端不铺完整 stderr");
  assert.match(lastEntry(f).checks?.[0].detail ?? "", /line5 SECRET/, "journal 里留完整原文");
});

test("写盘失败（ENOSPC）：目标字节不变，备份进 journal，repair 能续", async () => {
  const f = prepared();
  const before = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  let writes = 0;
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      writeFile: (path, text) => {
        writes++;
        writeFileSync(path, text.slice(0, 5), "utf8");
        const error = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
        error.code = "ENOSPC";
        throw error;
      },
    },
  });
  assert.equal(writes, 1);
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /写盘失败——ENOSPC/);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), before);

  const failed = lastEntry(f);
  assert.equal(failed.status, "partial", "备份一落盘就要进 journal，不能再停在 planned");
  const mcpRecord = failed.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(mcpRecord?.written, false);
  assert.ok(mcpRecord?.backup, "备份路径必须进 journal");
  assert.ok(existsSync(mcpRecord.backup), "备份文件真的在");

  const repaired = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
  });
  assert.equal(repaired.code, 0, f.lines.join("\n"));
});

test("写前重读：beforeWrite 改盘 → 退 1、文件保留、无备份、不记已写", async () => {
  const f = prepared();
  const changed = "{}\n";
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith(".mcp.json")) writeFileSync(absPath, changed, "utf8");
      },
    },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /写前发现内容变了/);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), changed, "改盘后的文件原样保留");
  assert.equal(existsSync(join(wiringRoot("project", f.projectRoot, f.home), "backups")), false, "还没备份就停了");

  const entry = lastEntry(f);
  assert.equal(entry.status, "planned");
  assert.equal(entry.files.find((file) => file.path.endsWith(".mcp.json"))?.written, false);
  assert.equal(entry.files.find((file) => file.path.endsWith(".mcp.json"))?.backup, undefined);
});

test("写前重读：计划时不存在、写前出现 → 报冲突退 1，文件保留，不出备份，不记已写", async () => {
  const f = fixture();
  // .mcp.json 计划时还没有；settings.json 有别人的 hook，两个文件都有要加的单元。
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const appeared = '{ "mcpServers": { "mine": { "command": "other-tool" } } }\n';
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith(".mcp.json")) writeFileSync(absPath, appeared, "utf8");
      },
    },
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.match(text, /写前发现文件出现了/);
  assert.match(text, /这次一起放弃的改动/, "早退要把没做的改动点名");
  assert.match(text, /mcp:anysearch/, "被放弃的单元要能看到");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), appeared, "新出现的文件原样保留");
  assert.equal(existsSync(join(wiringRoot("project", f.projectRoot, f.home), "backups")), false, "还没备份就停了");

  const entry = lastEntry(f);
  assert.equal(entry.status, "planned");
  const record = entry.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, false, "一个字节没写");
  assert.equal(record?.backup, undefined, "没备份");
});

test("写前重读：计划时没有、写前出现但读不出来 → 仍报冲突退 1，不写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith(".mcp.json")) mkdirSync(absPath);
      },
    },
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.match(text, /写前发现文件出现了（计划时还没有），但读不出来/);
  assert.ok(statSync(join(f.projectRoot, ".mcp.json")).isDirectory(), "出现的东西原样保留");
  const record = lastEntry(f).files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, false, "读不出来就不写");
});

test("写前重读：计划时在、写前读不出来 → 退 1，文件不动", async () => {
  const f = prepared();
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith("settings.json")) {
          unlinkSync(absPath);
          mkdirSync(absPath);
        }
      },
    },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /写前重读失败——文件可能被锁\/权限变了/);
  assert.ok(statSync(join(f.projectRoot, ".claude/settings.json")).isDirectory(), "现场原样保留");
  const record = lastEntry(f).files.find((file) => file.path.endsWith("settings.json"));
  assert.equal(record?.written, false, "读不出来就不写");
});

test("写前重读：计划时没有、现在也读不出来 → 退 1，不写", {
  skip: process.platform === "win32" ? "symlink loop needs privileges on Windows" : false,
}, async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  // 自指软链：read 报 ELOOP，existsSync 也说不存在。
  symlinkSync(".mcp.json", join(f.projectRoot, ".mcp.json"));
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /写前重读失败——计划时没有，现在也读不出来/);
  assert.ok(lstatSync(join(f.projectRoot, ".mcp.json")).isSymbolicLink(), "现场原样保留");
  const record = lastEntry(f).files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, false, "读不出来就不写");
});

test("写前重读发生在第二个文件：已经写成的文件不算被放弃", async () => {
  const f = prepared();
  const changed = "{}\n";
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith("settings.json")) writeFileSync(absPath, changed, "utf8");
      },
    },
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.match(text, /写前发现内容变了/);
  assert.match(text, /这次一起放弃的改动/);
  const abandoned = text.slice(text.indexOf("这次一起放弃的改动"));
  assert.match(abandoned, /settings\.json/, "被放弃的是第二个文件");
  assert.ok(!abandoned.includes("mcp:anysearch"), "已经写成的文件不算放弃");
  assert.match(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), /anysearch/, "第一个文件已经写成");
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), changed, "第二个文件保留现场");

  const entry = lastEntry(f);
  assert.equal(entry.status, "partial");
  assert.equal(entry.files.find((file) => file.path.endsWith(".mcp.json"))?.written, true, "第一个文件按已写记账");
  assert.equal(entry.files.find((file) => file.path.endsWith("settings.json"))?.written, false, "第二个文件没写");
});

test("rename 抛错且目标没有新内容：照旧报写盘失败，不冒充已写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      rename: {
        rename: (from, to) => {
          // 把 tmp 挪去别处再抛：目标既没有新内容，也读不出来。
          renameSync(from, `${to}.stray`);
          throw new Error("injected rename failure");
        },
      },
    },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /写盘失败——injected rename failure/);
  assert.equal(existsSync(join(f.projectRoot, ".mcp.json")), false, "没写成就是没写成");
  const record = lastEntry(f).files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, false);
});

test("rename 落地后才报的错：不报「写盘失败」，按已写记账，退 1", async () => {
  const f = prepared();
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: {
      rename: {
        rename: (from, to) => {
          renameSync(from, to);
          throw new Error("injected after-rename failure");
        },
      },
    },
  });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(!text.includes("写盘失败"), "落地之后才报的错不能报成写盘失败");
  assert.match(text, /新内容已经写进文件了，但收尾时报错/);
  assert.match(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), /anysearch/, "第一个文件已经写成新内容");
  assert.ok(!readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8").includes("ans-hook"), "后面的文件不再写");

  const abandoned = text.slice(text.indexOf("这次一起放弃的改动"));
  assert.match(abandoned, /settings\.json/, "没写的文件要点名");
  assert.ok(!abandoned.includes("mcp:anysearch"), "已经写成的文件不算放弃");

  const entry = lastEntry(f);
  assert.equal(entry.status, "partial");
  const record = entry.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, true, "提交点过了就按已写记账");
  assert.equal(record?.verified, true, "写后重读验过");
  assert.equal(entry.files.find((file) => file.path.endsWith("settings.json"))?.written, false, "后面的文件没写");
});

test("写后验证失败：退 1、partial 写 verified:false、不回滚，repair 能修", async () => {
  const f = prepared();
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
    write: { writeFile: (path) => writeFileSync(path, "{}", "utf8") },
  });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /验证没全过|写后内容跟预期对不上/);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), "{}", "不回滚");

  const entry = lastEntry(f);
  assert.equal(entry.status, "partial");
  const record = entry.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.equal(record?.written, true);
  assert.equal(record?.verified, false);

  const repaired = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verifyIo: false,
  });
  assert.equal(repaired.code, 0, f.lines.join("\n"));
});

test("status 离线读上次 checks 和时间，退 1，JSON 带安全字段但不带 checks 原文", () => {
  const f = prepared();
  const ts = "2026-12-03T10:00:00.000Z";
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "status-last-checks", ts, op: "connect", host: "claude", status: "done", files: [],
    checks: [{ layer: "session", state: "failed", detail: "上次会话层没通过", ms: 3 }],
  });
  const out: string[] = [];
  const err: string[] = [];
  const result = runHostStatus(["claude"], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text),
    projectRoot: f.projectRoot, home: f.home, json: true, env: {},
  });
  assert.equal(result.code, 1, "上次实测失败也是「证明不了」，离线不装绿");
  const doc = JSON.parse(out.join("")) as {
    verification?: { state?: string; checkedAt?: string; checks?: unknown };
    nextSteps?: string[];
  };
  assert.equal(doc.verification?.state, "failed", "退 1 的原因在文档里");
  assert.equal(doc.verification?.checkedAt, ts);
  assert.ok(!("checks" in (doc.verification ?? {})), "checks 原文（可能带 stderr）照旧不吐");
  assert.ok(
    doc.nextSteps?.some((step) => step.startsWith("ans host repair claude") && step.includes("--project")),
    "退 1 时给一条能直接跑的下一步，且带 --project",
  );
  assert.equal(result.report?.verification.state, "failed");
  assert.equal(result.report?.verification.checkedAt, ts);
  assert.match(err.join(""), /上次实测.*2026-12-03T10:00:00\.000Z/, "人话带上次结论和时间");
  assert.match(err.join(""), /下一步：ans host repair claude/, "人话也给出下一步");
});

test("status 离线进程层失败：下一步 repair 带 --verify=deep，不被会话层的绿洗掉", () => {
  const f = prepared();
  const ts = "2026-12-03T10:00:00.000Z";
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "status-process-failed", ts, op: "connect", host: "claude", status: "done", files: [],
    checks: [
      { layer: "session", state: "ok", detail: "会话层过了", ms: 3 },
      { layer: "process", state: "failed", detail: "MCP 起不来", ms: 60 },
    ],
  });
  const out: string[] = [];
  const err: string[] = [];
  const result = runHostStatus(["claude"], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text),
    projectRoot: f.projectRoot, home: f.home, json: true, env: {},
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(out.join("")) as { nextSteps?: string[] };
  assert.equal(doc.nextSteps?.length, 1, "只推一条");
  assert.ok(doc.nextSteps?.[0].includes("--verify=deep"), "进程层失败要用 deep 才能重跑同一层");
  assert.ok(doc.nextSteps?.[0].includes("--project"), "照抄要落在同一个项目");
  assert.match(err.join(""), /下一步：ans host repair claude .*--verify=deep/);
});

test("status 冲突 + 上次实测失败：不推注定修不了的 repair", () => {
  const f = prepared();
  // 认得出本工具、没有基线 → 计划里是 conflict；repair 也会因冲突早退。
  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--custom"], env: {} } },
  }, null, 2));
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "failed-with-conflict", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude",
    status: "done", files: [],
    checks: [{ layer: "session", state: "failed", detail: "上次没通过", ms: 3 }],
  });
  const out: string[] = [];
  const err: string[] = [];
  const result = runHostStatus(["claude"], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text),
    projectRoot: f.projectRoot, home: f.home, json: true, env: {},
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(out.join("")) as { nextSteps?: string[] };
  assert.deepEqual(doc.nextSteps, [], "冲突没处理完，repair 也修不了");
  assert.ok(!err.join("").includes("下一步："), "人话也别推");
});

test("status 中断 + 上次实测失败：只保留中断的 repair，不再推一条验证用的", async () => {
  const f = prepared();
  const connected = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, verify: "config",
  });
  assert.equal(connected.code, 0, "先接好，制造一个没有冲突的现场");
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "partial-with-checks", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: true, verified: false }],
    units: {},
    checks: [{ layer: "process", state: "failed", detail: "MCP 起不来", ms: 60 }],
  });
  const out: string[] = [];
  const err: string[] = [];
  const result = runHostStatus(["claude"], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text),
    projectRoot: f.projectRoot, home: f.home, json: true, env: {},
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(out.join("")) as { nextSteps?: string[] };
  assert.equal(doc.nextSteps?.length, 1, "中断已经给了一条，不再叠验证那条");
  assert.ok(!doc.nextSteps?.[0].includes("--verify=deep"), "中断的下一步是续收，不是重跑进程层");
  assert.ok(!err.join("").includes("下一步："), "验证失败不再另起一行");
});

test("status 的下一步：目标就是当前目录时不补 --project", () => {
  // macOS 的 tmpdir 是 /var 软链，先取真实路径，chdir 后 cwd 才和 projectRoot 对得上。
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ans-cwd-")));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const prev = process.cwd();
  try {
    process.chdir(project);
    appendEntry(wiringRoot("project", project, home), {
      id: "failed-in-cwd", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude",
      status: "done", files: [],
      checks: [{ layer: "session", state: "failed", detail: "没通过", ms: 3 }],
    });
    const out: string[] = [];
    const result = runHostStatus(["claude"], {
      stdout: (text) => out.push(text), projectRoot: project, home, json: true, env: {},
    });
    assert.equal(result.code, 1);
    const doc = JSON.parse(out.join("")) as { nextSteps?: string[] };
    assert.deepEqual(doc.nextSteps, ["ans host repair claude"], "就在目标目录里，不用再带 --project");
  } finally {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true });
  }
});

test("status 的下一步：项目路径含 % 时不给拼不出来的命令", (t) => {
  if (process.platform !== "win32") {
    t.skip("cmd 只在 Windows 展开 %");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "ans-100%cfg-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  try {
    appendEntry(wiringRoot("project", project, home), {
      id: "failed-percent", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude",
      status: "done", files: [],
      checks: [{ layer: "session", state: "failed", detail: "没通过", ms: 3 }],
    });
    const out: string[] = [];
    const err: string[] = [];
    const result = runHostStatus(["claude"], {
      stdout: (text) => out.push(text), stderr: (text) => err.push(text),
      projectRoot: project, home, json: true, env: {},
    });
    assert.equal(result.code, 1);
    const doc = JSON.parse(out.join("")) as { nextSteps?: string[] };
    assert.deepEqual(doc.nextSteps, [], "cmd 会展开 %，不给可能落错目录的命令");
    assert.match(err.join(""), /没法拼成可直接复制的命令/, "人话要说明为什么没给命令");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("status 更晚的无 checks 接线记录让旧结论失效", () => {
  const f = prepared();
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "checks-before-config", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude", status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "通过", ms: 1 }],
  });
  appendEntry(root, {
    id: "config-after-checks", ts: "2026-12-03T11:00:00.000Z", op: "connect", host: "claude", status: "done", files: [],
  });
  const result = runHostStatus(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.report?.hosts[0].verification?.state, "unchecked");
  assert.match(result.report?.hosts[0].verification?.detail ?? "", /接线改动/);
});

test("status 跨 project/user journal 取最新的 checks", (t) => {
  const f = prepared();
  const host: HostDef = {
    id: "multi-scope-status", title: "多 scope 测试宿主", tier: "wired", todoAfterConnect: [],
    files: [
      {
        scope: "project", relPath: "multi.json", format: "jsonc",
        units: [{ type: "json-key", id: "mcp:project", path: ["mcpServers", "anysearch"], candidate: { command: "ans-mcp" } }],
      },
      {
        scope: "user", relPath: "multi-user.json", format: "jsonc",
        units: [{ type: "json-key", id: "mcp:user", path: ["mcpServers", "anysearch"], candidate: { command: "ans-mcp" } }],
      },
    ],
  };
  HOSTS[host.id] = host;
  t.after(() => { delete HOSTS[host.id]; });
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "project-checks", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: host.id, status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "项目级旧结论", ms: 1 }],
  });
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "user-checks", ts: "2026-12-03T12:00:00.000Z", op: "connect", host: host.id, status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "用户级新结论", ms: 1 }],
  });
  const result = runHostStatus([host.id], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.report?.verification.checkedAt, "2026-12-03T12:00:00.000Z");
});

test("status 移除后的旧 checks 不再冒充当前已验证", () => {
  const f = prepared();
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "before-remove-checks", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude", status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "通过", ms: 1 }],
  });
  appendEntry(root, {
    id: "after-remove", ts: "2026-12-03T11:00:00.000Z", op: "remove", host: "claude", status: "done", files: [],
  });
  const result = runHostStatus(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.report?.verification.state, "unchecked");
  assert.match(result.report?.verification.detail ?? "", /1 个宿主未验证/);
  assert.match(result.report?.hosts[0].verification?.detail ?? "", /接线改动/);
});

test("status repair 续收 remove 后不再沿用旧 checks", () => {
  const f = prepared();
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "before-repair-checks", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude", status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "通过", ms: 1 }],
  });
  appendEntry(root, {
    id: "repair-remove-done", ts: "2026-12-03T11:00:00.000Z", op: "repair", host: "claude", status: "done", files: [],
  });
  const result = runHostStatus(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.report?.hosts[0].verification?.state, "unchecked");
  assert.match(result.report?.hosts[0].verification?.detail ?? "", /接线改动/);
});

test("status 多宿主部分未验证时，聚合结论不说全部通过", () => {
  const f = prepared();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "only-claude-checks", ts: "2026-12-03T10:00:00.000Z", op: "connect", host: "claude", status: "done", files: [],
    checks: [{ layer: "session", state: "ok", detail: "通过", ms: 1 }],
  });
  const result = runHostStatus(["claude", "codebuddy"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.report?.verification.state, "unchecked");
  assert.match(result.report?.verification.detail ?? "", /1 个宿主未验证/);
  assert.equal(result.report?.hosts.find((entry) => entry.host === "claude")?.verification?.state, "ok");
  assert.equal(result.report?.hosts.find((entry) => entry.host === "codebuddy")?.verification?.state, "unchecked");
});

test("status 离线不读凭据文件，--live 才读", async (t) => {
  const f = prepared();
  mkdirSync(join(f.home, ".ans"), { recursive: true });
  writeFileSync(join(f.home, ".ans/credentials.json"), "{}\n", "utf8");
  const reads = observeCredentialReads(t);

  runHostStatus(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.ok(!reads.some((path) => path.endsWith("credentials.json")), "离线不碰凭据文件");

  await runHostStatusLive(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {}, verifyIo: false,
  });
  assert.ok(reads.some((path) => path.endsWith("credentials.json")), "--live 会读凭据文件");
});

test("status --live 现跑会话层和进程层，JSON 带 verification 和时间", async () => {
  const f = prepared();
  const session = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const mcp = spawnStub(mcpResponder(ALL_TOOLS));
  const spawn: VerifySpawn = (command, args, options) =>
    args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : session.spawn(command, args, options);
  const out: string[] = [];
  const err: string[] = [];
  const result = await runHostStatusLive(["claude"], {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text),
    projectRoot: f.projectRoot, home: f.home, json: true, env: {}, verifyIo: { spawn },
  });
  assert.equal(result.code, 0, err.join(""));
  const doc = JSON.parse(out.join("")) as {
    verification: { state: string; checkedAt?: string };
    hosts: Array<{ verification: { state: string; checkedAt?: string } }>;
  };
  assert.equal(doc.verification.state, "ok");
  assert.ok(doc.verification.checkedAt, "本次实测带时间");
  assert.equal(doc.hosts[0].verification.state, "ok");
  assert.deepEqual(result.report?.hosts[0].verification?.checks?.map((check) => check.layer), ["session", "process"]);
  assert.ok(!("checks" in doc.verification), "JSON 不铺探针原始 detail");
  assert.match(err.join(""), /--live 会读取用户凭据文件/);
  assert.ok(!err.join("").includes("默认离线只看设没设，不读密钥值"), "live 不再说离线那句");
});

test("status --live 任一层失败退 1，结论仍带时间", async () => {
  const f = prepared();
  const session = spawnStub(sessionResponder(""));
  const mcp = spawnStub(mcpResponder(ALL_TOOLS));
  const spawn: VerifySpawn = (command, args, options) =>
    args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : session.spawn(command, args, options);
  const out: string[] = [];
  const result = await runHostStatusLive(["claude"], {
    stdout: (text) => out.push(text), stderr: () => {},
    projectRoot: f.projectRoot, home: f.home, json: true, env: {}, verifyIo: { spawn },
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(out.join("")) as { verification: { state: string; checkedAt?: string } };
  assert.equal(doc.verification.state, "failed");
  assert.ok(doc.verification.checkedAt);
});
