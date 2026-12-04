// verify 模块的反假绿测试：每一层都用假子进程跑，不依赖本机装没装产品。
// 重点不是「函数返回了」，而是六种看起来绿的情况都必须 failed：
// 假 bin 只挂 3 个工具、哑适配器只回 {}、hook 空 stdout 退 0、永不退出的 bin、
// --verify=config 的账本没有 checks、会话层失败不改 entry.status。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import { HOSTS, hookCommandFor } from "../../src/host-wiring/hosts.js";
import { makeProbeCwd, verifyHost } from "../../src/host-wiring/verify/index.js";
import type { VerifyChild, VerifySpawn } from "../../src/host-wiring/verify/child.js";
import { SESSION_HOSTS } from "../../src/host-wiring/verify/payloads.js";
import { appendEntry, readJournal } from "../../src/host-wiring/journal.js";
import { productBin } from "../../src/host-wiring/verify/commands.js";

/** 大部分用例只关心结论；需要限制时直接用 verifyHost 解构。 */
async function verifyChecks(...args: Parameters<typeof verifyHost>) {
  return (await verifyHost(...args)).checks;
}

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
  private readonly stdinErrorListeners: Array<(error: Error) => void> = [];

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
    on: (_event: "error", listener: (error: Error) => void) => {
      this.stdinErrorListeners.push(listener);
      return this.stdin;
    },
  };

  emitStdinError(error: Error): void {
    for (const listener of [...this.stdinErrorListeners]) listener(error);
  }

  kill(signal?: NodeJS.Signals): boolean {
    const actual = signal ?? "SIGTERM";
    this.kills.push(actual);
    this.onKill?.(actual);
    return true;
  }

  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close" | "error", listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void)): unknown {
    if (event === "close") this.closeListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void);
    else this.errorListeners.push(listener as (error: Error) => void);
    return this;
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    for (const listener of [...this.closeListeners]) listener(code, signal);
  }

  emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) listener(error);
  }

  asChild(): VerifyChild {
    return this as unknown as VerifyChild;
  }
}

function spawnStub(script: (child: FakeChild) => void): { spawn: VerifySpawn; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const spawn: VerifySpawn = () => {
    const child = new FakeChild();
    children.push(child);
    script(child);
    return child.asChild();
  };
  return { spawn, children };
}

function closeSoon(child: FakeChild, code: number | null, signal: NodeJS.Signals | null = null): void {
  setImmediate(() => child.emitClose(code, signal));
}

/** 正常 MCP：initialize 回包后 tools/list 回给定名单。 */
function mcpResponder(names: string[], stderr = "", protocolVersion = "2025-11-25") {
  return (child: FakeChild) => {
    let stderrWritten = false;
    child.onWrite = (chunk) => {
      if (stderr && !stderrWritten) {
        stderrWritten = true;
        child.stderr.write(stderr);
      }
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number; method?: string };
        if (message.method === "initialize") {
          queueMicrotask(() => child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion,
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
    child.onKill = () => closeSoon(child, 0, null);
  };
}

function sessionResponder(stdout: string, stderr = "", code: number | null = 0) {
  return (child: FakeChild) => {
    child.onEnd = () => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      closeSoon(child, code, null);
    };
  };
}

const CLAUDE_ENVELOPE = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    additionalContext: "[anysearch] project index unavailable: No Git root or .ans/config.toml found.",
  },
});

test("进程层：用当前产品的绝对路径起，5 个工具名对得上才算 ok", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const base = spawnStub(mcpResponder(["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"]));
  const spawn: VerifySpawn = (command, args, options) => {
    calls.push({ command, args });
    return base.spawn(command, args, options);
  };

  const checks = await verifyChecks("claude", "project", ["process"], { spawn });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].layer, "process");
  assert.equal(checks[0].state, "ok", checks[0].detail);
  assert.ok(checks[0].ms >= 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.execPath);
  assert.ok(isAbsolute(calls[0].args[0]), "MCP bin 必须是绝对路径");
  assert.ok(calls[0].args[0].endsWith(join("bin", "ans-mcp.cjs")), calls[0].args[0]);
});

test("隔离环境：ANS_* 全摘，HOME/USERPROFILE 落在探针目录", async () => {
  const seen: Array<{ cwd: string; env: NodeJS.ProcessEnv }> = [];
  const base = spawnStub(mcpResponder(["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"]));
  const spawn: VerifySpawn = (command, args, options) => {
    seen.push({ cwd: options.cwd, env: options.env });
    return base.spawn(command, args, options);
  };
  process.env.ANS_VERIFY_TEST = "should-be-dropped";
  try {
    const checks = await verifyChecks("claude", "project", ["process"], { spawn });
    assert.equal(checks[0].state, "ok", checks[0].detail);
  } finally {
    delete process.env.ANS_VERIFY_TEST;
  }
  assert.equal(seen.length, 1);
  assert.equal(Object.keys(seen[0].env).some((key) => key.startsWith("ANS_")), false);
  assert.ok((seen[0].env.HOME ?? "").startsWith(seen[0].cwd), seen[0].env.HOME);
  assert.ok((seen[0].env.USERPROFILE ?? "").startsWith(seen[0].cwd), seen[0].env.USERPROFILE);
});

test("协议回显不是请求值：failed，不把没协商当 ok", async () => {
  const { spawn } = spawnStub(mcpResponder(["search_web"], "", "2024-11-05"));
  const checks = await verifyChecks("claude", "project", ["process"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /协议版本对不上/);
  assert.match(checks[0].detail, /2024-11-05/);
});

test("假 bin 只挂 3 个工具：failed，detail 带缺的工具名和 stderr 原文", async () => {
  const { spawn } = spawnStub(mcpResponder(["search_web", "ans_chat", "recall_memory"], "server exploded\n"));
  const checks = await verifyChecks("claude", "project", ["process"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /research_web/);
  assert.match(checks[0].detail, /query_knowledge/);
  assert.match(checks[0].detail, /server exploded/);
});

test("spawn 抛错：failed 带原因，不把异常抛给调用方", async () => {
  const spawn: VerifySpawn = () => {
    throw new Error("spawn nope");
  };
  const checks = await verifyChecks("claude", "project", ["process"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /起 ans-mcp 失败/);
  assert.match(checks[0].detail, /spawn nope/);
});

test("bin 不存在：failed 指向真正缺的路径", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ans-product-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ bin: { "ans-mcp": "bin/nope.cjs" } }));
  const { spawn, children } = spawnStub(mcpResponder(["search_web"]));
  const checks = await verifyChecks("claude", "project", ["process"], { spawn, productRoot: root });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /找不到当前产品的 MCP 入口/);
  assert.equal(children.length, 0, "bin 不存在就不该 spawn");
});

test("initialize 返回 error、tools/list 返回 error、没有 tools 数组：都 failed", async () => {
  const initError = spawnStub((child) => {
    child.onKill = () => closeSoon(child, 0);
    child.onWrite = (chunk) => {
      const message = JSON.parse(chunk) as { id?: number };
      child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { message: "init boom" } }) + "\n");
    };
  });
  const a = await verifyChecks("claude", "project", ["process"], { spawn: initError.spawn });
  assert.equal(a[0].state, "failed");
  assert.match(a[0].detail, /initialize 返回错误/);
  assert.match(a[0].detail, /init boom/);

  const toolsError = spawnStub((child) => {
    child.onKill = () => closeSoon(child, 0);
    child.onWrite = (chunk) => {
      const message = JSON.parse(chunk) as { id?: number; method?: string };
      if (message.method === "initialize") {
        child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25" } }) + "\n");
      } else if (message.method === "tools/list") {
        child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { message: "tools boom" } }) + "\n");
      }
    };
  });
  const b = await verifyChecks("claude", "project", ["process"], { spawn: toolsError.spawn });
  assert.equal(b[0].state, "failed");
  assert.match(b[0].detail, /tools\/list 返回错误/);
  assert.match(b[0].detail, /tools boom/);

  const noArray = spawnStub((child) => {
    child.onKill = () => closeSoon(child, 0);
    child.onWrite = (chunk) => {
      const message = JSON.parse(chunk) as { id?: number; method?: string };
      child.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: message.method === "initialize" ? { protocolVersion: "2025-11-25" } : {},
      }) + "\n");
    };
  });
  const c = await verifyChecks("claude", "project", ["process"], { spawn: noArray.spawn });
  assert.equal(c[0].state, "failed");
  assert.match(c[0].detail, /没回 tools 数组/);
});

test("stdout 混了非 JSON 行：跳过它，后面的协议回包照常认", async () => {
  const base = mcpResponder(["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"]);
  const { spawn } = spawnStub((child) => {
    base(child);
    const inner = child.onWrite;
    child.onWrite = (chunk) => {
      child.stdout.write("not json\n");
      inner?.(chunk);
    };
  });
  const checks = await verifyChecks("claude", "project", ["process"], { spawn });
  assert.equal(checks[0].state, "ok", checks[0].detail);
});

test("子进程异步 error：failed，不把异常抛给调用方", async () => {
  const { spawn, children } = spawnStub((child) => {
    child.onKill = () => closeSoon(child, 0);
  });
  const pending = verifyChecks("claude", "project", ["process"], { spawn });
  children[0].emitError(new Error("ENOENT"));
  const checks = await pending;
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /起子进程失败/);
  assert.match(checks[0].detail, /ENOENT/);
});

test("永不退出的 bin：5 秒超时后 SIGTERM → SIGKILL，结论是超时不是 ok", async () => {
  const { spawn, children } = spawnStub((child) => {
    child.onKill = (signal) => {
      if (signal === "SIGKILL") closeSoon(child, null, "SIGKILL");
    };
  });
  const started = Date.now();
  const checks = await verifyChecks("claude", "project", ["process"], { spawn, timeoutMs: 20, killGraceMs: 5 });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /20ms 内没走完/);
  assert.deepEqual(children[0].kills, ["SIGTERM", "SIGKILL"]);
  assert.ok(Date.now() - started < 2_000, "测试自己的超时不该等到 5 秒");
});

test("SIGKILL 后还不 close：硬上限仍给 failed，不把 CLI 挂住", async () => {
  const { spawn, children } = spawnStub(() => {
    // 信号全忽略、永远不 close。
  });
  const started = Date.now();
  const checks = await verifyChecks("claude", "project", ["process"], { spawn, timeoutMs: 20, killGraceMs: 5 });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /20ms 内没走完/);
  assert.deepEqual(children[0].kills, ["SIGTERM", "SIGKILL"]);
  assert.ok(Date.now() - started < 2_000);
});

test("stdin 异步 EPIPE：记 failed，不让未捕获异常把 CLI 崩掉", async () => {
  const { spawn } = spawnStub((child) => {
    child.onKill = () => closeSoon(child, null, "SIGTERM");
    child.onWrite = () => {
      queueMicrotask(() => child.emitStdinError(new Error("write EPIPE")));
    };
  });
  const checks = await verifyChecks("claude", "project", ["process"], { spawn, timeoutMs: 200, killGraceMs: 5 });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /写 stdin 失败/);
  assert.match(checks[0].detail, /EPIPE/);
});

test("stdout 一直没有换行：超过上限就 failed，不无限涨内存", async () => {
  const { spawn } = spawnStub((child) => {
    child.onKill = () => closeSoon(child, null, "SIGTERM");
    child.onWrite = () => {
      queueMicrotask(() => child.stdout.write("x".repeat(33 * 1024)));
    };
  });
  const checks = await verifyChecks("claude", "project", ["process"], { spawn, timeoutMs: 200, killGraceMs: 5 });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /stdout 里有一行超过/);
});

test("会话层：用当前产品的绝对 hook bin，适配器认得出、信封字段齐，ok 带 provenance", async () => {
  const calls: string[] = [];
  const base = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const spawn: VerifySpawn = (command, args, options) => {
    calls.push(args[0]);
    return base.spawn(command, args, options);
  };
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "ok", checks[0].detail);
  assert.equal(checks[0].layer, "session");
  assert.ok(isAbsolute(calls[0]), "hook bin 必须是绝对路径");
  assert.ok(calls[0].endsWith(join("bin", "ans-hook-claude.cjs")), calls[0]);
  assert.match(checks[0].provenance ?? "", /Verified: Claude Code 2\.1\.251, 2026-09-17/);
});

test("codex / codebuddy 的 provenance 各说各的", async () => {
  const codex = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const codexChecks = await verifyChecks("codex", "user", ["session"], { spawn: codex.spawn });
  assert.equal(codexChecks[0].state, "ok", codexChecks[0].detail);
  assert.match(codexChecks[0].provenance ?? "", /Verified: codex-cli 0\.142\.5, 2026-09-17/);

  const codebuddyEnvelope = JSON.stringify({ hookSpecificOutput: { additionalContext: "context" } });
  const codebuddy = spawnStub(sessionResponder(codebuddyEnvelope));
  const codebuddyChecks = await verifyChecks("codebuddy", "project", ["session"], { spawn: codebuddy.spawn });
  assert.equal(codebuddyChecks[0].state, "ok", codebuddyChecks[0].detail);
  assert.match(codebuddyChecks[0].provenance ?? "", /Verified: CodeBuddy Code 2\.151\.0, 2026-09-16/);
  assert.match(codebuddyChecks[0].provenance ?? "", /ans-hook-codebuddy bin form has not been re-run/);
});

test("antigravity：喂 PreInvocation，拿到 injectSteps 才算认得出", async () => {
  const calls: string[] = [];
  const base = spawnStub(sessionResponder(JSON.stringify({ injectSteps: [{ ephemeralMessage: "ans host verify pending card" }] })));
  const spawn: VerifySpawn = (command, args, options) => {
    calls.push(args[1]);
    return base.spawn(command, args, options);
  };
  const checks = await verifyChecks("antigravity", "user", ["session"], { spawn });
  assert.equal(checks[0].state, "ok", checks[0].detail);
  assert.equal(calls[0], "PreInvocation");
  assert.match(checks[0].provenance ?? "", /Antigravity CLI \(agy\) 1\.2\.5/);
});

test("会话层失败分支：退出码非 0、stdout 不是 JSON、stdout 不是对象", async () => {
  const exit = spawnStub(sessionResponder(CLAUDE_ENVELOPE, "", 1));
  const a = await verifyChecks("claude", "project", ["session"], { spawn: exit.spawn });
  assert.equal(a[0].state, "failed");
  assert.match(a[0].detail, /退出码 1/);

  const notJson = spawnStub(sessionResponder("not json"));
  const b = await verifyChecks("claude", "project", ["session"], { spawn: notJson.spawn });
  assert.equal(b[0].state, "failed");
  assert.match(b[0].detail, /stdout 不是 JSON/);

  for (const wrongShape of ["[]", JSON.stringify("string")]) {
    const shape = spawnStub(sessionResponder(wrongShape));
    const c = await verifyChecks("claude", "project", ["session"], { spawn: shape.spawn });
    assert.equal(c[0].state, "failed", wrongShape);
    assert.match(c[0].detail, /不是对象/, wrongShape);
  }
});

test("stderr 超 32KB 且信封正常：不能确认没有报错行，仍然 failed", async () => {
  const big = "e".repeat(40 * 1024);
  const { spawn } = spawnStub(sessionResponder(CLAUDE_ENVELOPE, big));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /没法确认后面没有适配器报错行/);
});

test("脏目录里的 ok 也带限制说明，不只失败才说", async (t) => {
  const a = mkdtempSync(join(tmpdir(), "ans-dirty-ok-a-"));
  const b = mkdtempSync(join(tmpdir(), "ans-dirty-ok-b-"));
  t.after(() => { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); });
  mkdirSync(join(a, ".git"));
  mkdirSync(join(b, ".git"));
  const { spawn } = spawnStub(mcpResponder(["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"]));
  const { checks, limitation } = await verifyHost("claude", "project", ["process"], { spawn, probeBases: [a, b] });
  assert.equal(checks[0].state, "ok", checks[0].detail);
  assert.match(limitation ?? "", /判定可能受项目身份影响/);
  assert.ok(!checks[0].detail.includes("判定可能受项目身份影响"), "限制不混进 detail");
});

test("stderr 超 32KB：失败 detail 明说已截断，不装完整", async () => {
  const big = "e".repeat(40 * 1024);
  const { spawn } = spawnStub(sessionResponder("{}", big));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /超过上限，已截断/);
});

test("stdout 超 32KB：先说被截断，不误报 JSON 格式", async () => {
  const big = "x".repeat(40 * 1024);
  const { spawn } = spawnStub(sessionResponder(big));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /被截断/);
});

test("stderr 里正常的 decode 字样不算解码失败", async () => {
  const { spawn } = spawnStub(sessionResponder(CLAUDE_ENVELOPE, "decoded 12 hits\n"));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "ok", checks[0].detail);
});

test("哑适配器只回 {}：会话层 failed", async () => {
  const { spawn } = spawnStub(sessionResponder("{}"));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /信封不对/);
});

test("hook 空 stdout 但退 0：必须 failed", async () => {
  const { spawn } = spawnStub(sessionResponder(""));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /stdout 是空的/);
});

test("stderr 有适配器报错行：即使退出码 0、信封也对，仍然 failed", async () => {
  const { spawn } = spawnStub(sessionResponder(CLAUDE_ENVELOPE, "[anysearch] hook error: Unexpected token in JSON\n"));
  const checks = await verifyChecks("claude", "project", ["session"], { spawn });
  assert.equal(checks[0].state, "failed");
  assert.match(checks[0].detail, /适配器报错行/);
});

test("只跑请求的层：process 不喂 hook，session 不起 MCP", async () => {
  const processOnly = spawnStub(mcpResponder(["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"]));
  const processChecks = await verifyChecks("claude", "project", ["process"], { spawn: processOnly.spawn });
  assert.deepEqual(processChecks.map((check) => check.layer), ["process"]);
  assert.equal(processOnly.children.length, 1);

  const sessionOnly = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const sessionChecks = await verifyChecks("claude", "project", ["session"], { spawn: sessionOnly.spawn });
  assert.deepEqual(sessionChecks.map((check) => check.layer), ["session"]);
  assert.equal(sessionOnly.children.length, 1);
  assert.ok(sessionOnly.children[0].written.includes("PreToolUse"), "喂的是录制的宿主载荷");
});

test("两层一起跑：顺序固定，共用一个临时目录，跑完删掉", async () => {
  const names = ["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"];
  const mcp = spawnStub(mcpResponder(names));
  const hook = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  const cwds: string[] = [];
  const spawn: VerifySpawn = (command, args, options) => {
    cwds.push(options.cwd);
    return args[0].includes("ans-mcp") ? mcp.spawn(command, args, options) : hook.spawn(command, args, options);
  };
  const checks = await verifyChecks("claude", "project", ["process", "session"], { spawn });
  assert.deepEqual(checks.map((check) => check.layer), ["process", "session"]);
  assert.equal(cwds.length, 2);
  assert.equal(cwds[0], cwds[1]);
  assert.equal(existsSync(cwds[0]), false, "临时目录用完要删");
});

test("productBin：package.json 是 null、没有 bin、没有这条命令都带原因返回", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ans-product-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), "null");
  assert.deepEqual(productBin(root, "ans-mcp"), { ok: false, detail: `${root}/package.json 不是对象` });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x" }));
  const noBin = productBin(root, "ans-mcp");
  assert.equal(noBin.ok, false);
  if (!noBin.ok) assert.match(noBin.detail, /没有可用的 bin 映射/);

  writeFileSync(join(root, "package.json"), JSON.stringify({ bin: { other: "bin/other.cjs" } }));
  const noCommand = productBin(root, "ans-mcp");
  assert.equal(noCommand.ok, false);
  if (!noCommand.ok) assert.match(noCommand.detail, /没有 ans-mcp 这条 bin/);
});

test("没写过文件的 scope / 不在册的宿主：不编 ok，直接空数组", async () => {
  const { spawn, children } = spawnStub(sessionResponder(CLAUDE_ENVELOPE));
  assert.deepEqual(await verifyChecks("codex", "project", ["process", "session"], { spawn }), []);
  assert.deepEqual(await verifyChecks("dsh", "user", ["process"], { spawn }), []);
  assert.equal(children.length, 0);
});

test("每个 wired 宿主都有录制载荷", () => {
  const wired = Object.values(HOSTS).filter((host) => host.tier === "wired").map((host) => host.id);
  assert.deepEqual([...SESSION_HOSTS].sort(), wired.sort());
});

test("hookCommandFor 从已注册的 candidate 回读，不另造表", () => {
  assert.equal(hookCommandFor("claude"), "ans-hook-claude");
  assert.equal(hookCommandFor("codex"), "ans-hook-codex");
  assert.equal(hookCommandFor("codebuddy"), "ans-hook-codebuddy");
  assert.equal(hookCommandFor("antigravity"), "ans-hook-antigravity");
  assert.equal(hookCommandFor("constructor"), undefined);
});

test("判项目身份用真实 home：用户根的 .ans/config.toml 不算项目", (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "ans-fake-home-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const base = mkdtempSync(join(fakeHome, "work-"));
  mkdirSync(join(fakeHome, ".ans"));
  writeFileSync(join(fakeHome, ".ans", "config.toml"), "");
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  const probe = makeProbeCwd([base], env);
  t.after(() => probe.cleanup());
  assert.equal(probe.limitation, undefined, "用户根不是项目，不该掉进兜底");
  assert.ok(probe.cwd.startsWith(base));
});

test("临时目录：两个 base 都脏时带限制说明，不静默降级", (t) => {
  const a = mkdtempSync(join(tmpdir(), "ans-dirty-a-"));
  const b = mkdtempSync(join(tmpdir(), "ans-dirty-b-"));
  t.after(() => { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); });
  mkdirSync(join(a, ".git"));
  mkdirSync(join(b, ".git"));
  const probe = makeProbeCwd([a, b]);
  t.after(() => probe.cleanup());
  assert.match(probe.limitation ?? "", /项目身份/);
  assert.ok(probe.cwd.startsWith(a), "兜底用调用方给的第一档，不跳回系统 tmpdir");
});

test("临时目录：祖先有 .git 就换下一个 base，脏候选被删掉", (t) => {
  const dirty = mkdtempSync(join(tmpdir(), "ans-dirty-"));
  const clean = mkdtempSync(join(tmpdir(), "ans-clean-"));
  t.after(() => { rmSync(dirty, { recursive: true, force: true }); rmSync(clean, { recursive: true, force: true }); });
  mkdirSync(join(dirty, ".git"));
  const probe = makeProbeCwd([dirty, clean]);
  t.after(() => probe.cleanup());
  assert.ok(probe.cwd.startsWith(clean), probe.cwd);
  assert.equal(readdirSync(dirty).filter((name) => name.startsWith("ans-verify-")).length, 0, "脏 base 里的候选要删掉");
});

test("journal 首次写入就是 0600", (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 上 chmod 是空操作");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "ans-verify-mode-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  appendEntry(root, {
    id: "op-mode",
    ts: new Date().toISOString(),
    op: "connect",
    host: "claude",
    status: "done",
    files: [],
  });
  const file = join(root, "journal.jsonl");
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // 老文件先是松的，追加前要先收紧。
  const loose = mkdtempSync(join(tmpdir(), "ans-verify-mode-loose-"));
  t.after(() => rmSync(loose, { recursive: true, force: true }));
  const looseFile = join(loose, "journal.jsonl");
  writeFileSync(looseFile, "", { mode: 0o644 });
  appendEntry(loose, {
    id: "op-mode-2",
    ts: new Date().toISOString(),
    op: "connect",
    host: "claude",
    status: "done",
    files: [],
  });
  assert.equal(statSync(looseFile).mode & 0o777, 0o600);
});

test("会话层失败不改 entry.status：done + failed check 不算中断；config 账本没有 checks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ans-verify-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  appendEntry(root, {
    id: "op-config",
    ts: new Date().toISOString(),
    op: "connect",
    host: "claude",
    status: "done",
    files: [],
  });

  appendEntry(root, {
    id: "op-session-failed",
    ts: new Date().toISOString(),
    op: "connect",
    host: "claude",
    status: "done",
    files: [],
    checks: [{ layer: "session", state: "failed", detail: "stdout 是空的", ms: 12 }],
  });

  const lines = readFileSync(join(root, "journal.jsonl"), "utf8").trim().split("\n");
  assert.ok(!("checks" in JSON.parse(lines[0])), "--verify=config 的账本不写 checks");
  assert.deepEqual(JSON.parse(lines[1]).checks, [
    { layer: "session", state: "failed", detail: "stdout 是空的", ms: 12 },
  ]);

  const { entries } = readJournal(root);
  assert.equal(entries.find((entry) => entry.id === "op-session-failed")?.status, "done");
  assert.ok(entries.every((entry) => entry.status === "done"), "会话层失败不等于操作中断");
});
