// Shared hook runner — the pipeline every host adapter goes through, pinned
// with fake adapters so the order stays: parse -> project -> gate ->
// Pre/Post decision -> index -> output, and every fail-open leg keeps its shape.
//
// Run: npx tsx apps/plugin/test/adapter-runner.test.ts

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HOOK_ERROR_PREFIX } from "@anysearch-cli/kernel/hook-error-prefix";
import {
  runHook,
  type HookAdapter,
  type HookIo,
  type HookRuntime,
} from "../src/hooks/adapter-runner.js";
import type { HookDecision, HookInput } from "../src/hooks/core.js";

let passed = 0;
let failed = 0;

async function testAsync(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

interface Recorder {
  calls: string[];
  decisions: HookInput[];
  writes: Array<{
    projectRoot: string | null;
    toolName: string;
    entries: HookDecision["indexEntries"];
    sessionId: string;
  }>;
}

function recorder(): Recorder {
  return { calls: [], decisions: [], writes: [] };
}

function fakeAdapter(rec: Recorder, overrides: Partial<HookAdapter> = {}): HookAdapter {
  return {
    readEvent(stdin, argv) {
      rec.calls.push("readEvent");
      const event = stdin.hook_event_name ?? stdin.event;
      return typeof event === "string" ? event : argv[0] ?? "";
    },
    readTool(stdin) {
      rec.calls.push("readTool");
      return {
        name: typeof stdin.tool_name === "string" ? stdin.tool_name : "",
        input: (stdin.tool_input as Record<string, unknown>) ?? {},
        response: stdin.tool_response,
      };
    },
    readContext(stdin, io) {
      rec.calls.push("readContext");
      return {
        cwd: io.cwd,
        sessionId: typeof stdin.session_id === "string" ? stdin.session_id : "",
        projectPath: typeof stdin.cwd === "string" ? stdin.cwd : "",
      };
    },
    onStart() {
      rec.calls.push("onStart");
    },
    onToolUse(inv) {
      rec.calls.push("onToolUse:" + inv.event);
      return { hookSpecificOutput: { hookEventName: inv.event } };
    },
    ...overrides,
  };
}

function fakeRuntime(rec: Recorder, overrides: Partial<HookRuntime> = {}): HookRuntime {
  return {
    async makePreToolUseDecision(input) {
      rec.calls.push("makePreToolUseDecision");
      rec.decisions.push(input);
      return { additionalContext: "preheat text" };
    },
    makePostToolUseDecision(input) {
      rec.calls.push("makePostToolUseDecision");
      rec.decisions.push(input);
      return {
        distilledOutput: "distilled text",
        indexEntries: [{ title: "t", url: "https://example.com/a", snippet: "s", source: "synthetic", contentHash: "h" }],
      };
    },
    async indexToProject(projectRoot, toolName, entries, sessionId) {
      rec.calls.push("indexToProject");
      rec.writes.push({ projectRoot, toolName, entries, sessionId });
    },
    ...overrides,
  };
}

function io(stdin: string, opts: { argv?: string[]; cwd?: string; env?: NodeJS.ProcessEnv } = {}): HookIo {
  return {
    stdin,
    argv: opts.argv ?? [],
    cwd: opts.cwd ?? "/nonexistent-project",
    env: opts.env ?? {},
  };
}

testAsync("PreToolUse: parse -> project -> gate -> decision -> output", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ans-runner-")));
  mkdirSync(join(dir, ".git"));
  try {
    const rec = recorder();
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__anysearch__search_web",
      tool_input: { query: "q" },
      session_id: "s1",
      cwd: dir,
    });
    const result = await runHook(fakeAdapter(rec), io(payload, { env: process.env }), fakeRuntime(rec));

    assert.deepEqual(rec.calls, [
      "readEvent",
      "readTool",
      "readContext",
      "onStart",
      "makePreToolUseDecision",
      "onToolUse:PreToolUse",
    ]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: "PreToolUse" } });

    const decisionInput = rec.decisions[0];
    assert.equal(decisionInput.projectPath, dir, "the git root is resolved before the decision runs");
    assert.equal(decisionInput.event, "PreToolUse");
    assert.equal(decisionInput.toolName, "mcp__anysearch__search_web");
    assert.deepEqual(decisionInput.toolInput, { query: "q" });
    assert.equal(decisionInput.sessionId, "s1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

testAsync("PostToolUse: unwraps content blocks, indexes, then lets the adapter answer", async () => {
  const rec = recorder();
  const toolResponse = [{
    type: "text",
    text: JSON.stringify({
      results: [{ title: "a", url: "https://example.com/a", snippet: "s", source: "synthetic" }],
    }),
  }];
  const payload = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "search_web",
    tool_input: { query: "q" },
    tool_response: toolResponse,
    session_id: "s2",
  });
  const result = await runHook(fakeAdapter(rec), io(payload), fakeRuntime(rec));

  assert.deepEqual(rec.calls, [
    "readEvent",
    "readTool",
    "readContext",
    "onStart",
    "makePostToolUseDecision",
    "indexToProject",
    "onToolUse:PostToolUse",
  ]);
  const toolOutput = rec.decisions[0].toolOutput as { results: unknown[] };
  assert.equal(toolOutput.results.length, 1, "array-of-blocks response must unwrap to the real tool output");
  assert.equal(rec.writes[0].projectRoot, null, "an unknown project writes no index rows");
  assert.equal(rec.writes[0].toolName, "search_web");
  assert.equal(rec.writes[0].entries?.length, 1);
  assert.equal(rec.writes[0].sessionId, "s2");
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: "PostToolUse" } });
});

testAsync("unparseable stdin: exit 0, no output, no callbacks", async () => {
  const rec = recorder();
  const result = await runHook(fakeAdapter(rec), io("not json {{{"), fakeRuntime(rec));
  assert.deepEqual(result, { stdout: "", stderr: "", exitCode: 0 });
  assert.deepEqual(rec.calls, []);
});

testAsync("non-object JSON is read as an empty payload, not a crash", async () => {
  const rec = recorder();
  for (const payload of ["null", "42", "\"text\"", "[]"]) {
    const result = await runHook(fakeAdapter(rec), io(payload), fakeRuntime(rec));
    assert.deepEqual(result, { stdout: "", stderr: "", exitCode: 0 }, payload);
  }
  assert.deepEqual(rec.calls.slice(0, 4), ["readEvent", "readTool", "readContext", "onStart"]);
  assert.equal(rec.decisions.length, 0);
});

testAsync("non-ans tool: silent by default and no decision", async () => {
  const rec = recorder();
  const payload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  const result = await runHook(fakeAdapter(rec), io(payload), fakeRuntime(rec));
  assert.equal(result.stdout, "");
  assert.deepEqual(rec.calls, ["readEvent", "readTool", "readContext", "onStart"]);
});

testAsync("non-ans tool: the adapter can keep the host's safe shape", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ans-runner-")));
  mkdirSync(join(dir, ".git"));
  try {
    const rec = recorder();
    let seenProjectRoot: string | null | undefined;
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "run_command", cwd: dir });
    const result = await runHook(
      fakeAdapter(rec, {
        whenNotAnsTool: (inv) => {
          seenProjectRoot = inv.projectRoot;
          return { decision: "allow" };
        },
      }),
      io(payload, { env: process.env }),
      fakeRuntime(rec),
    );
    assert.equal(result.stdout, '{"decision":"allow"}');
    assert.equal(seenProjectRoot, dir, "the project resolves before the gate, even for a non-ans tool");
    assert.equal(rec.decisions.length, 0, "the gate stops before any decision");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

testAsync("non-ans PostToolUse: the adapter answers and nothing is decided or indexed", async () => {
  const rec = recorder();
  const result = await runHook(
    fakeAdapter(rec, { whenNotAnsTool: () => ({}) }),
    io(JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash" })),
    fakeRuntime(rec),
  );
  assert.equal(result.stdout, "{}");
  assert.deepEqual(rec.calls, ["readEvent", "readTool", "readContext", "onStart"]);
});

testAsync("decision failure: stderr prefix + exit 0 + the adapter's safe shape", async () => {
  const rec = recorder();
  const runtime = fakeRuntime(rec, {
    async makePreToolUseDecision() { throw new Error("boom"); },
  });
  const payload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "search_web", tool_input: { query: "q" } });
  const result = await runHook(
    fakeAdapter(rec, { onError: () => ({ decision: "allow" }) }),
    io(payload),
    runtime,
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, HOOK_ERROR_PREFIX + "boom\n");
  assert.equal(result.stdout, '{"decision":"allow"}');
});

testAsync("a throwing reader still exits 0 with the prefix and no stdout", async () => {
  const rec = recorder();
  const adapter = fakeAdapter(rec, {
    readEvent() { throw new Error("read boom"); },
  });
  const result = await runHook(adapter, io("{}"), fakeRuntime(rec));
  assert.deepEqual(result, { stdout: "", stderr: HOOK_ERROR_PREFIX + "read boom\n", exitCode: 0 });
});

testAsync("a throwing onError still returns the prefixed result", async () => {
  const rec = recorder();
  const runtime = fakeRuntime(rec, {
    async makePreToolUseDecision() { throw new Error("boom"); },
  });
  const result = await runHook(
    fakeAdapter(rec, { onError: () => { throw new Error("onError boom"); } }),
    io(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "search_web" })),
    runtime,
  );
  assert.deepEqual(result, { stdout: "", stderr: HOOK_ERROR_PREFIX + "boom\n", exitCode: 0 });
});

testAsync("a failing stdin read still exits 0 with the prefix", async () => {
  const rec = recorder();
  const broken = {
    async *[Symbol.asyncIterator]() {
      throw new Error("stdin boom");
    },
  };
  const result = await runHook(fakeAdapter(rec), { ...io(""), stdin: broken }, fakeRuntime(rec));
  assert.deepEqual(result, { stdout: "", stderr: HOOK_ERROR_PREFIX + "stdin boom\n", exitCode: 0 });
  assert.deepEqual(rec.calls, []);
});

testAsync("stdin chunks split mid-character decode once", async () => {
  const rec = recorder();
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "search_web",
    tool_input: { query: "中文查询" },
  });
  const bytes = Buffer.from(payload, "utf8");
  const splitAt = bytes.indexOf(Buffer.from("中", "utf8")) + 1;
  const stream = (async function* () {
    yield bytes.subarray(0, splitAt);
    yield bytes.subarray(splitAt);
  })();
  await runHook(fakeAdapter(rec), { ...io(""), stdin: stream }, fakeRuntime(rec));
  assert.equal(rec.decisions[0].toolInput.query, "中文查询");
});

testAsync("an unserializable adapter output keeps the prefix and the safe shape", async () => {
  const rec = recorder();
  const result = await runHook(
    fakeAdapter(rec, {
      onToolUse: () => ({ big: 1n }),
      onError: () => ({ decision: "allow" }),
    }),
    io(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "search_web" })),
    fakeRuntime(rec),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '{"decision":"allow"}');
  assert.ok(result.stderr.startsWith(HOOK_ERROR_PREFIX), result.stderr);
});

testAsync("SessionStart: the adapter prints raw text and no tool pipeline runs", async () => {
  const rec = recorder();
  const payload = JSON.stringify({ hook_event_name: "SessionStart" });
  const result = await runHook(
    fakeAdapter(rec, { sessionStart: () => "ROUTING CARD" }),
    io(payload),
    fakeRuntime(rec),
  );
  assert.equal(result.stdout, "ROUTING CARD");
  assert.deepEqual(rec.calls, ["readEvent", "readTool", "readContext", "onStart"]);
});

testAsync("other events: the adapter answers and the tool gate does not run", async () => {
  const rec = recorder();
  const result = await runHook(
    fakeAdapter(rec, { onUnknownEvent: (inv) => ({ event: inv.event }) }),
    io(JSON.stringify({ invocationNum: 0 }), { argv: ["PreInvocation"] }),
    fakeRuntime(rec),
  );
  assert.deepEqual(JSON.parse(result.stdout), { event: "PreInvocation" });
  assert.equal(rec.decisions.length, 0);
});

process.on("exit", () => {
  console.log("  adapter-runner: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
