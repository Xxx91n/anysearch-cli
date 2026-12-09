// scripts/hooks/doc-guard.mjs and scripts/doc-guard-leak.mjs contract tests.
// Runs in CI check-build (`scripts/test/*.test.mjs`) with zero external deps.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertNoDocGuardLeaks, findDocGuardLeaks } from "../doc-guard-leak.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const GUARD_SCRIPT = path.join(REPO_ROOT, "scripts", "hooks", "doc-guard.mjs");

function runGuard({ host, payload, cwd = REPO_ROOT, env = {}, scriptPath = GUARD_SCRIPT, hostFlagStyle = "space" }) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const mergedEnv = { ...process.env, ...env };
  if (!("ANS_ALLOW_CORE_DOCS" in env)) {
    delete mergedEnv.ANS_ALLOW_CORE_DOCS;
  }
  const hostArgs = hostFlagStyle === "equals"
    ? [`--host=${host}`]
    : ["--host", host];
  const result = spawnSync(process.execPath, [scriptPath, ...hostArgs], {
    cwd,
    input,
    encoding: "utf8",
    env: mergedEnv,
  });
  assert.equal(result.error, undefined, `spawn error: ${result.error?.message}`);
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}; stderr=${result.stderr}`);
  return result.stdout;
}

function makeTempRepo(prefix = "doc-guard-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, "scripts", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(dir, "apps", "plugin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.zh-CN.md"), "# 测试\n", "utf8");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# agents\n", "utf8");
  fs.writeFileSync(path.join(dir, "GLOSSARY.md"), "# glossary\n", "utf8");
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "# changelog\n", "utf8");
  fs.writeFileSync(path.join(dir, "apps", "plugin", "AGENTS.md"), "# plugin\n", "utf8");
  fs.copyFileSync(GUARD_SCRIPT, path.join(dir, "scripts", "hooks", "doc-guard.mjs"));
  return dir;
}

const PROTECTED_TARGETS = [
  "README.md",
  "README.zh-CN.md",
  "AGENTS.md",
  "GLOSSARY.md",
  "scripts/hooks/doc-guard.mjs",
  ".claude/settings.json",
  ".agents/hooks.json",
  ".codebuddy/settings.json",
  ".codex/hooks.json",
];

test("all 4 hosts block protected core docs and guard files with exact protocol shapes", () => {
  const repo = makeTempRepo();
  try {
    for (const rel of PROTECTED_TARGETS) {
      const abs = path.join(repo, rel);

      // Antigravity: strict protojson { decision: "force_ask", reason }
      const agyOut = runGuard({
        host: "antigravity",
        cwd: path.join(repo, ".agents"),
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          toolCall: { name: "edit_file", args: { Path: abs } },
          workspacePaths: [repo],
        },
      });
      const agyJson = JSON.parse(agyOut);
      assert.deepEqual(Object.keys(agyJson).sort(), ["decision", "reason"]);
      assert.equal(agyJson.decision, "force_ask", `antigravity should force_ask on ${rel}`);
      assert.match(agyJson.reason, /ANS_ALLOW_CORE_DOCS=1/);

      // Claude Code: hookSpecificOutput with hookEventName + permissionDecision: "ask"
      const claudeOut = runGuard({
        host: "claude",
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: { file_path: rel },
          cwd: repo,
        },
      });
      const claudeJson = JSON.parse(claudeOut);
      assert.equal(claudeJson.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(claudeJson.hookSpecificOutput.permissionDecision, "ask");
      assert.match(claudeJson.hookSpecificOutput.permissionDecisionReason, /ANS_ALLOW_CORE_DOCS=1/);

      // CodeBuddy: hookSpecificOutput with permissionDecision: "ask" (no hookEventName required)
      const cbOut = runGuard({
        host: "codebuddy",
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_input: { file_path: rel },
          cwd: repo,
        },
      });
      const cbJson = JSON.parse(cbOut);
      assert.equal(cbJson.hookSpecificOutput.permissionDecision, "ask");
      assert.match(cbJson.hookSpecificOutput.permissionDecisionReason, /ANS_ALLOW_CORE_DOCS=1/);

      // Codex: hookSpecificOutput with hookEventName + permissionDecision: "deny"
      const codexOut = runGuard({
        host: "codex",
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "apply_patch",
          tool_input: {
            input: `*** Begin Patch\n*** Update File: ${rel}\n@@\n-old\n+new\n*** End Patch\n`,
          },
          cwd: repo,
        },
      });
      const codexJson = JSON.parse(codexOut);
      assert.equal(codexJson.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(codexJson.hookSpecificOutput.permissionDecision, "deny");
      assert.match(codexJson.hookSpecificOutput.permissionDecisionReason, /ANS_ALLOW_CORE_DOCS=1/);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("legacy Antigravity tool names (write_to_file / replace_file_content / multi_replace_file_content) are caught", () => {
  const repo = makeTempRepo();
  try {
    for (const toolName of ["write_to_file", "replace_file_content", "multi_replace_file_content"]) {
      const out = runGuard({
        host: "antigravity",
        cwd: path.join(repo, ".agents"),
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          toolCall: { name: toolName, args: { TargetFile: path.join(repo, "AGENTS.md") } },
          workspacePaths: [repo],
        },
      });
      assert.equal(JSON.parse(out).decision, "force_ask", `${toolName} should be guarded`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("unprotected files (apps/plugin/AGENTS.md, CHANGELOG.md, source files) pass and Antigravity never emits {}", () => {
  const repo = makeTempRepo();
  try {
    const allowedTargets = ["apps/plugin/AGENTS.md", "CHANGELOG.md", "packages/kernel/src/index.ts"];
    for (const rel of allowedTargets) {
      const agyOut = runGuard({
        host: "antigravity",
        cwd: path.join(repo, ".agents"),
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          toolCall: { name: "write_file", args: { Path: path.join(repo, rel) } },
          workspacePaths: [repo],
        },
      });
      assert.notEqual(agyOut.trim(), "{}", "Antigravity must never emit {} on PreToolUse");
      assert.deepEqual(JSON.parse(agyOut), { decision: "allow" }, `Antigravity should allow ${rel}`);

      for (const host of ["claude", "codebuddy", "codex"]) {
        const out = runGuard({
          host,
          cwd: repo,
          env: { DOC_GUARD_ROOT: repo },
          payload: {
            hook_event_name: "PreToolUse",
            tool_name: "Edit",
            tool_input: { file_path: rel },
            cwd: repo,
          },
        });
        assert.equal(out, "", `${host} should emit empty stdout on allow for ${rel}`);
      }
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("shell commands: writes, ancestor removals, and git overwrites are caught; pure reads and subpackage writes pass", () => {
  const repo = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(repo, "touch-readme.patch"),
      "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# test\n+# changed\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "touch-guard.patch"),
      "--- a/scripts/hooks/doc-guard.mjs\n+++ b/scripts/hooks/doc-guard.mjs\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "rel-guard.patch"),
      "--- a/hooks/doc-guard.mjs\n+++ b/hooks/doc-guard.mjs\n@@ -1 +1 @@\n-a\n+b\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "apps", "plugin", "sub-agents.patch"),
      "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-# plugin\n+# changed\n",
      "utf8",
    );
    const blockedCommands = [
      "echo hi > README.md",
      "echo hi>README.md",
      "echo hi >| AGENTS.md",
      "echo hi >& README.md",
      "echo hi >> GLOSSARY.md",
      "cd apps/plugin | cat; printf 'x' > AGENTS.md",
      "printf 'x' | tee AGENTS.md",
      "printf 'x' | tee -a README.zh-CN.md",
      "sed -i 's/a/b/' AGENTS.md",
      "cp /tmp/foo README.md",
      "cp -t . /tmp/README.md",
      "mv README.md README.bak",
      "mv scripts /tmp/moved-scripts",
      "rm scripts/hooks/doc-guard.mjs",
      "rm -rf scripts",
      "git checkout -- README.md",
      "git -c core.autocrlf=false checkout -- README.md",
      "git checkout -- .",
      "git restore README.md",
      "git restore scripts",
      "git reset --hard HEAD",
      "git switch -f main",
      "git rm README.md",
      "git mv README.md README.bak",
      "git apply touch-readme.patch",
      "git apply -v touch-readme.patch",
      "git apply --check --apply touch-readme.patch",
      "git apply not-yet-created.patch",
      "cd apps/plugin && git -C ../.. apply touch-readme.patch",
      "cd scripts && git apply ../touch-guard.patch",
      "git apply --directory=scripts rel-guard.patch",
      "git -C scripts apply --include=scripts/hooks/doc-guard.mjs ../touch-guard.patch",
      "git -C . apply < touch-readme.patch",
      "cat touch-readme.patch | git apply",
      "cat touch-readme.patch | git apply -p 1",
      "git apply -p1 -",
      "git apply --include=README.md any.patch",
      "patch README.md touch-readme.patch",
      "patch -p1 < touch-readme.patch",
      "cd apps/plugin && patch -d ../.. -p1 < sub-agents.patch",
      "cd apps/plugin && patch -d../.. -p1 < sub-agents.patch",
      "cat touch-readme.patch | patch -p1",
      "cat touch-readme.patch | patch -p 1",
      "bash -c \"echo x > README.md\"",
      "bash -c \"echo x > \\\"README.md\\\"\"",
      "echo x 2> README.md",
      "echo x 12> README.md",
      "truncate -s 0 README.md",
      "cmd /C \"echo x > README.md\"",
      "sh -c 'rm -rf scripts'",
      "env bash -c \"sed -i 's/a/b/' AGENTS.md\"",
      "eval \"echo x > GLOSSARY.md\"",
      "dd if=/dev/zero of=README.md count=1",
      "curl -s -o README.md https://example.com",
      "curl -oREADME.md https://example.com",
      "curl -dfoo -o README.md https://example.com",
      "curl -sLo README.md https://example.com",
      "curl -O https://example.com/README.md",
      "curl -OJ https://example.com/README.md",
      "curl --remote-name-all https://example.com/README.md",
      "wget -q -O AGENTS.md https://example.com",
      "wget -OAGENTS.md https://example.com",
      "wget -OGLOSSARY.md https://example.com",
      "wget https://example.com/AGENTS.md",
      "Set-Content README.md x",
      "Out-File -FilePath AGENTS.md",
      "cd scripts && echo hi > hooks/doc-guard.mjs",
      "node -e \"fs.writeFileSync('AGENTS.md', 'x')\"",
      "node -e 'fs.writeFileSync(\"AGENTS.md\", \"x\")'",
      "python3 -c \"open('README.md', 'w').write('x')\"",
    ];
    for (const cmd of blockedCommands) {
      const out = runGuard({
        host: "claude",
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: cmd },
          cwd: repo,
        },
      });
      assert.ok(out.length > 0, `expected Bash command to be caught: ${cmd}`);
      assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "ask", cmd);

      const agyOut = runGuard({
        host: "antigravity",
        cwd: path.join(repo, ".agents"),
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          toolCall: { name: "run_command", args: { CommandLine: cmd } },
          workspacePaths: [repo],
        },
      });
      assert.equal(JSON.parse(agyOut).decision, "force_ask", `Antigravity run_command should catch: ${cmd}`);
    }

    const allowedCommands = [
      "cat README.md",
      "rg foo AGENTS.md",
      'rg "a > README.md" src/',
      "grep a\\>b README.md",
      "grep bar GLOSSARY.md",
      "head -n 20 README.zh-CN.md",
      "tail -n 10 AGENTS.md",
      "git diff README.md",
      "git log -n 5 -- AGENTS.md",
      "git status -sb",
      "git apply --help",
      "git apply --check touch-readme.patch",
      "git apply --stat touch-readme.patch",
      "git apply --directory=apps/plugin touch-readme.patch",
      "cd apps/plugin && git apply sub-agents.patch",
      "git -C apps/plugin apply sub-agents.patch",
      "patch --version",
      "patch --dry-run -p1 < touch-readme.patch",
      "git mv foo.mjs scripts",
      "git checkout -b feat/new-branch",
      "truncate -s 0 -r README.md other.md",
      "curl --remote-time https://example.com/README.md",
      "curl -s https://example.com/README.md",
      `git -C "${os.tmpdir()}" reset --hard HEAD`,
      "cd apps/plugin && patch -p1 < sub-agents.patch",
      "cd apps/plugin && patch -p1 new-unprotected.md < sub-agents.patch",
      "cd apps/plugin && patch -p1 -isub-agents.patch new-unprotected.md",
      "echo hi >> apps/plugin/AGENTS.md",
      "cd apps/plugin && echo hi > AGENTS.md",
      "sed -i 's/a/b/' apps/plugin/AGENTS.md",
      "echo hi > CHANGELOG.md",
    ];
    for (const cmd of allowedCommands) {
      const out = runGuard({
        host: "claude",
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: cmd },
          cwd: repo,
        },
      });
      assert.equal(out, "", `expected Bash command to pass: ${cmd}`);

      const agyOut = runGuard({
        host: "antigravity",
        cwd: path.join(repo, ".agents"),
        env: { DOC_GUARD_ROOT: repo },
        payload: {
          toolCall: { name: "run_command", args: { CommandLine: cmd } },
          workspacePaths: [repo],
        },
      });
      assert.deepEqual(JSON.parse(agyOut), { decision: "allow" }, `Antigravity run_command should allow: ${cmd}`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Windows backslash/drive paths, --host=equals form, and Codex apply_patch Move to", () => {
  const repo = makeTempRepo();
  try {
    // Backslashes + lowercase on nested guard path + `--host=claude` flag style
    const claudeOut = runGuard({
      host: "claude",
      hostFlagStyle: "equals",
      cwd: repo,
      env: { DOC_GUARD_ROOT: repo },
      payload: {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: ".claude\\SETTINGS.JSON" },
        cwd: repo,
      },
    });
    assert.equal(JSON.parse(claudeOut).hookSpecificOutput.permissionDecision, "ask");

    // Windows drive-letter path normalized against a matching Windows root
    const winRoot = process.platform === "win32" ? repo : "C:\\repo";
    const winTarget = process.platform === "win32"
      ? path.join(repo, "readme.md").replace(/\//g, "\\")
      : "C:\\repo\\readme.md";
    const driveOut = runGuard({
      host: "claude",
      cwd: repo,
      env: { DOC_GUARD_ROOT: winRoot },
      payload: {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: winTarget },
        cwd: winRoot,
      },
    });
    assert.equal(JSON.parse(driveOut).hookSpecificOutput.permissionDecision, "ask");

    // Codex apply_patch moving an ordinary file onto a protected core doc
    const codexOut = runGuard({
      host: "codex",
      cwd: repo,
      env: { DOC_GUARD_ROOT: repo },
      payload: {
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        tool_input: {
          input: "*** Begin Patch\n*** Update File: tmp.md\n*** Move to: README.md\n@@\n-a\n+b\n*** End Patch\n",
        },
        cwd: repo,
      },
    });
    assert.equal(JSON.parse(codexOut).hookSpecificOutput.permissionDecision, "deny");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("symlink pointing to a protected root doc is caught via realpath", (t) => {
  const repo = makeTempRepo();
  const linkPath = path.join(repo, "alias-readme.md");
  try {
    try {
      fs.symlinkSync(path.join(repo, "README.md"), linkPath);
    } catch {
      t.skip("symlink creation not permitted in this environment");
      return;
    }
    const out = runGuard({
      host: "claude",
      cwd: repo,
      env: { DOC_GUARD_ROOT: repo },
      payload: {
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: "alias-readme.md" },
        cwd: repo,
      },
    });
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "ask");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Antigravity resolves repo root when run from .agents/ inside a spaced path", () => {
  const repo = makeTempRepo("doc guard spaced ");
  try {
    const agentsDir = path.join(repo, ".agents");
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANS_ALLOW_CORE_DOCS;
    delete cleanEnv.DOC_GUARD_ROOT;
    const result = spawnSync(
      process.execPath,
      ["../scripts/hooks/doc-guard.mjs", "--host", "antigravity"],
      {
        cwd: agentsDir,
        input: JSON.stringify({
          toolCall: { name: "edit_file", args: { Path: path.join(repo, "README.md") } },
          workspacePaths: [repo],
        }),
        encoding: "utf8",
        env: cleanEnv,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, "force_ask");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("multi-byte UTF-8 cwd split across stdin chunks still matches protected root files", async () => {
  const repo = makeTempRepo("doc-guard-测试-");
  try {
    const cleanEnv = { ...process.env, DOC_GUARD_ROOT: repo };
    delete cleanEnv.ANS_ALLOW_CORE_DOCS;
    const payloadBuf = Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: "AGENTS.md" },
        cwd: repo,
      }),
      "utf8",
    );
    // Split right inside the 3-byte UTF-8 sequence for "测" (0xe6 0xb5 0x8b).
    const cjkStart = payloadBuf.indexOf(Buffer.from("测", "utf8"));
    assert.ok(cjkStart > 0, "expected UTF-8 CJK bytes in payload");
    const splitAt = cjkStart + 1;

    const stdout = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [GUARD_SCRIPT, "--host", "claude"], {
        cwd: repo,
        env: cleanEnv,
      });
      const outChunks = [];
      let errText = "";
      let timer;
      const timerId = setTimeout(() => {
        child.kill();
        reject(new Error("doc-guard chunked stdin test timed out"));
      }, 5000);
      child.stdin.on("error", () => {});
      child.stdout.on("data", (d) => outChunks.push(d));
      child.stderr.on("data", (d) => { errText += d.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timerId);
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timerId);
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`exit ${code}: ${errText}`));
        else resolve(Buffer.concat(outChunks).toString("utf8"));
      });
      child.stdin.write(payloadBuf.subarray(0, splitAt));
      timer = setTimeout(() => child.stdin.end(payloadBuf.subarray(splitAt)), 10);
    });
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "ask");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("ANS_ALLOW_CORE_DOCS=1 bypasses guard on all 4 hosts", () => {
  const repo = makeTempRepo();
  try {
    const agyOut = runGuard({
      host: "antigravity",
      cwd: path.join(repo, ".agents"),
      env: { DOC_GUARD_ROOT: repo, ANS_ALLOW_CORE_DOCS: "1" },
      payload: {
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "README.md") } },
        workspacePaths: [repo],
      },
    });
    assert.deepEqual(JSON.parse(agyOut), { decision: "allow" });

    for (const host of ["claude", "codebuddy", "codex"]) {
      const out = runGuard({
        host,
        cwd: repo,
        env: { DOC_GUARD_ROOT: repo, ANS_ALLOW_CORE_DOCS: "1" },
        payload: {
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: { file_path: "README.md" },
          cwd: repo,
        },
      });
      assert.equal(out, "", `${host} should allow when ANS_ALLOW_CORE_DOCS=1`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("malformed JSON and empty stdin fail open; unknown --host logs diagnostic and exits 0", () => {
  for (const badInput of ["{not-json", ""]) {
    const agyOut = runGuard({ host: "antigravity", payload: badInput });
    assert.deepEqual(JSON.parse(agyOut), { decision: "allow" });

    for (const host of ["claude", "codebuddy", "codex"]) {
      const out = runGuard({ host, payload: badInput });
      assert.equal(out, "", `${host} must fail open on bad stdin`);
    }
  }

  const badHost = spawnSync(process.execPath, [GUARD_SCRIPT, "--host", "clade"], {
    cwd: REPO_ROOT,
    input: "{}",
    encoding: "utf8",
  });
  assert.equal(badHost.status, 0);
  assert.equal(badHost.stdout, "");
  assert.match(badHost.stderr, /unknown or missing --host/i);
});

test("committed repo hook configs use isolated keys, expected matchers, and valid commands", () => {
  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".agents", "hooks.json"), "utf8"));
  assert.ok("repo-doc-guard" in agy, ".agents/hooks.json must use dedicated top-level key repo-doc-guard");
  assert.ok(!("anysearch" in agy), ".agents/hooks.json must not collide with product anysearch key");
  const agyEntry = agy["repo-doc-guard"].PreToolUse[0];
  assert.equal(
    agyEntry.matcher,
    "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command",
  );
  assert.equal(
    agyEntry.hooks[0].command,
    "node ../scripts/hooks/doc-guard.mjs --host antigravity",
  );

  const claude = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".claude", "settings.json"), "utf8"));
  const docGuardGroup = claude.hooks.PreToolUse.find((group) =>
    Array.isArray(group.hooks) &&
    group.hooks.some((h) => h.command === "node scripts/hooks/doc-guard.mjs --host claude"),
  );
  assert.ok(docGuardGroup, ".claude/settings.json must contain a doc-guard PreToolUse matcher group");
  assert.equal(docGuardGroup.matcher, "Edit|Write|MultiEdit|Bash");
  assert.equal(docGuardGroup.hooks.length, 1, "doc-guard matcher group must not mix other hooks");
});

test("findDocGuardLeaks catches leaked files, references, missing dirs, oversized, extensionless, and UTF-16LE files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doc-guard-leak-"));
  try {
    fs.mkdirSync(path.join(tmp, "clean", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "clean", "dist", "index.js"), "export const ok = 1;\n", "utf8");
    assert.deepEqual(findDocGuardLeaks(path.join(tmp, "clean")), []);

    // Non-existent directory must report a problem, never silently pass.
    const missing = findDocGuardLeaks(path.join(tmp, "does-not-exist"));
    assert.equal(missing.length, 1);
    assert.match(missing[0], /directory does not exist/);

    fs.mkdirSync(path.join(tmp, "bad-file", "scripts", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-file", "scripts", "hooks", "doc-guard.mjs"), "// leak\n", "utf8");
    assert.equal(findDocGuardLeaks(path.join(tmp, "bad-file")).length, 1);

    fs.mkdirSync(path.join(tmp, "bad-ref", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-ref", "dist", "index.js"), 'const k = "repo-doc-guard";\n', "utf8");
    assert.equal(findDocGuardLeaks(path.join(tmp, "bad-ref")).length, 1);

    // Extensionless file (e.g. bin script / LICENSE) containing reference must also be caught.
    fs.mkdirSync(path.join(tmp, "bad-bin", "bin"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-bin", "bin", "ans"), "#!/bin/sh\necho doc-guard.mjs\n", "utf8");
    assert.equal(findDocGuardLeaks(path.join(tmp, "bad-bin")).length, 1);

    // Oversized file beyond scan budget must report a problem rather than silently passing.
    fs.mkdirSync(path.join(tmp, "oversized", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "oversized", "dist", "big.js.map"), "x".repeat(256), "utf8");
    const overProblems = findDocGuardLeaks(path.join(tmp, "oversized"), { maxTextScanBytes: 64 });
    assert.equal(overProblems.length, 1);
    assert.match(overProblems[0], /exceeds scan size budget/);

    // Odd-length UTF-16BE file must not throw ERR_INVALID_BUFFER_SIZE.
    fs.mkdirSync(path.join(tmp, "odd-utf16", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "odd-utf16", "dist", "odd.txt"), Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00]));
    assert.deepEqual(findDocGuardLeaks(path.join(tmp, "odd-utf16")), []);

    // UTF-16LE with BOM containing a forbidden reference must be decoded and flagged.
    fs.mkdirSync(path.join(tmp, "bad-utf16le", "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "bad-utf16le", "dist", "note.txt"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("doc-guard.mjs", "utf16le")]),
    );
    const utf16Problems = findDocGuardLeaks(path.join(tmp, "bad-utf16le"));
    assert.equal(utf16Problems.length, 1);
    assert.match(utf16Problems[0], /doc-guard\.mjs/);

    // UTF-16BE with BOM containing a forbidden reference must be byte-swapped and flagged.
    fs.mkdirSync(path.join(tmp, "bad-utf16be", "dist"), { recursive: true });
    const beBody = Buffer.from("doc-guard.mjs", "utf16le");
    beBody.swap16();
    fs.writeFileSync(
      path.join(tmp, "bad-utf16be", "dist", "note.txt"),
      Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]),
    );
    const utf16BeProblems = findDocGuardLeaks(path.join(tmp, "bad-utf16be"));
    assert.equal(utf16BeProblems.length, 1);
    assert.match(utf16BeProblems[0], /doc-guard\.mjs/);

    // Renamed/inlined doc-guard signature strings must be caught even without the filename.
    fs.mkdirSync(path.join(tmp, "bad-sig", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-sig", "dist", "bundle.js"), 'if (env.ANS_ALLOW_CORE_DOCS === "1") {}\n', "utf8");
    const sigProblems = findDocGuardLeaks(path.join(tmp, "bad-sig"));
    assert.equal(sigProblems.length, 1);
    assert.match(sigProblems[0], /ANS_ALLOW_CORE_DOCS/);

    // BOM-less UTF-16 / NUL-bearing text file containing a forbidden signature must still be caught.
    fs.mkdirSync(path.join(tmp, "bad-nul", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-nul", "dist", "no-bom.txt"), Buffer.from("ANS_ALLOW_CORE_DOCS", "utf16le"));
    const nulProblems = findDocGuardLeaks(path.join(tmp, "bad-nul"));
    assert.equal(nulProblems.length, 1);
    assert.match(nulProblems[0], /ANS_ALLOW_CORE_DOCS/);

    // Directory named `doc-guard` must be flagged even when its children are empty/innocuous.
    fs.mkdirSync(path.join(tmp, "bad-dir", "scripts", "doc-guard"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-dir", "scripts", "doc-guard", "noop.txt"), "hello\n", "utf8");
    const dirProblems = findDocGuardLeaks(path.join(tmp, "bad-dir"));
    assert.equal(dirProblems.length, 1);
    assert.match(dirProblems[0], /forbidden repo doc-guard directory/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("findDocGuardLeaks handles symlink cycles and flags broken symlinks", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doc-guard-symlink-"));
  try {
    const cycleRoot = path.join(tmp, "cycle");
    fs.mkdirSync(path.join(cycleRoot, "sub"), { recursive: true });
    fs.writeFileSync(path.join(cycleRoot, "sub", "ok.js"), "export const x = 1;\n", "utf8");
    const brokenRoot = path.join(tmp, "broken");
    fs.mkdirSync(brokenRoot, { recursive: true });
    try {
      fs.symlinkSync(cycleRoot, path.join(cycleRoot, "sub", "loop"), "dir");
      fs.symlinkSync(path.join(brokenRoot, "missing.txt"), path.join(brokenRoot, "dangling.txt"));
    } catch {
      t.skip("symlink creation not permitted in this environment");
      return;
    }
    // Directory symlink cycle must terminate cleanly without infinite recursion.
    assert.deepEqual(findDocGuardLeaks(cycleRoot), []);
    // Broken symlink must be reported as a problem rather than throwing or silently passing.
    const brokenProblems = findDocGuardLeaks(brokenRoot);
    assert.equal(brokenProblems.length, 1);
    assert.match(brokenProblems[0], /broken symlink/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("assertNoDocGuardLeaks reports pass and fail paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doc-guard-gate-"));
  try {
    fs.mkdirSync(path.join(tmp, "clean", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "clean", "dist", "index.js"), "export const ok = 1;\n", "utf8");
    fs.mkdirSync(path.join(tmp, "bad-ref", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bad-ref", "dist", "index.js"), 'const k = "repo-doc-guard";\n', "utf8");

    const passEvents = [];
    assertNoDocGuardLeaks(
      path.join(tmp, "clean"),
      "clean.tgz",
      "@anysearch-cli/cli",
      (msg) => passEvents.push({ kind: "fail", msg }),
      (level, msg) => passEvents.push({ kind: level, msg }),
    );
    assert.deepEqual(passEvents, [{ kind: "pass", msg: "@anysearch-cli/cli no doc-guard leak" }]);

    const failEvents = [];
    assertNoDocGuardLeaks(
      path.join(tmp, "bad-ref"),
      "bad.tgz",
      "@anysearch-cli/cli",
      (msg) => failEvents.push({ kind: "fail", msg }),
      (level, msg) => failEvents.push({ kind: level, msg }),
    );
    assert.equal(failEvents.length, 1);
    assert.equal(failEvents[0].kind, "fail");
    assert.match(failEvents[0].msg, /bad\.tgz \(@anysearch-cli\/cli\):.*repo-doc-guard/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/ship-gate.mjs wires assertNoDocGuardLeaks into publish-set tarball verification", () => {
  const shipGateSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts", "ship-gate.mjs"), "utf8");
  assert.match(shipGateSrc, /import\s+\{\s*assertNoDocGuardLeaks\s*\}\s+from\s+["']\.\/doc-guard-leak\.mjs["']/);
  assert.match(shipGateSrc, /if\s*\(\s*PACKAGED_APPS_AND_EXTENSIONS\.includes\(pkg\.name\)\s*\)\s*\{[\s\S]*?assertNoDocGuardLeaks\(pkgDir/);
});

test("workspace packages' publishable files and src/ have zero doc-guard leaks", () => {
  // Scans every package's `package.json`, `src/` (so CI pre-build runs still cover
  // source compiled into dist/lib), and every `files` whitelist entry, without touching
  // unpacked `test/` or local host configs.
  const cliPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "apps", "cli", "package.json"), "utf8"));
  assert.ok(
    Array.isArray(cliPkg.files) && !cliPkg.files.some((f) => /^test(?:\/|$)/.test(String(f))),
    "apps/cli must not publish test/",
  );

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doc-guard-pkg-files-"));
  try {
    for (const parent of ["apps", "packages"]) {
      const parentDir = path.join(REPO_ROOT, parent);
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgDir = path.join(parentDir, entry.name);
        const pkgJsonPath = path.join(pkgDir, "package.json");
        if (!fs.existsSync(pkgJsonPath)) continue;

        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
        const entriesToScan = [
          ...new Set([
            "package.json",
            "src",
            ...(Array.isArray(pkgJson.files) ? pkgJson.files : []),
          ]),
        ];

        const singleFilesDir = path.join(stageRoot, `${parent}-${entry.name}`);
        fs.mkdirSync(singleFilesDir, { recursive: true });
        const leaks = [];

        for (const rawEntry of entriesToScan) {
          const rel = String(rawEntry).replace(/^\.\//, "").replace(/\/+$/, "");
          if (!rel) continue;
          assert.ok(!rel.includes("*"), `${parent}/${entry.name} files entry "${rawEntry}" uses unsupported glob`);
          const full = path.join(pkgDir, rel);
          if (!fs.existsSync(full)) continue;
          const stat = fs.statSync(full);
          if (stat.isDirectory()) {
            for (const leak of findDocGuardLeaks(full)) {
              leaks.push(`${rel}/${leak}`);
            }
          } else if (stat.isFile()) {
            const dest = path.join(singleFilesDir, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(full, dest);
          }
        }
        leaks.push(...findDocGuardLeaks(singleFilesDir));
        assert.deepEqual(leaks, [], `${parent}/${entry.name} files/src must not contain doc-guard files or references`);
      }
    }
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
});
