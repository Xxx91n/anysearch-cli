import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkBridgeStdoutTree } from "../bridge-stdout-check.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeTree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "bridge-stdout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (files === null) return root;
  const bridgeDir = join(root, "apps", "mcp", "src", "bridge");
  mkdirSync(bridgeDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(bridgeDir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return root;
}

test("the real bridge passes with at least one frame write site", () => {
  const result = checkBridgeStdoutTree(repoRoot);
  assert.deepEqual(result.violations, []);
  assert.ok(result.writeSites >= 1);
});

test("accepts JSON-RPC frame writers with common callbacks and lifecycle hooks", (t) => {
  const root = makeTree(t, {
    "index.ts": [
      "// Do not use console.log here.",
      "const help = \"console.log is forbidden\";",
      "function matcher() { return /console.log/; }",
      "process.stdout.on(\"error\", () => {});",
      "process.stdout.off(\"error\", () => {});",
      "if (process.stdout.writableLength > 0) process.stdout.once(\"drain\", () => {});",
      "process.stdout.write(JSON.stringify(frame) + \"\\n\", onFrameWritten);",
      "process.stdout.write(JSON.stringify(frame) + \"\\n\", () => {});",
      "process.stdout.write(JSON.stringify(buildFrame()) + \"\\n\");",
    ].join("\n"),
  });
  const result = checkBridgeStdoutTree(root);
  assert.deepEqual(result.violations, []);
  assert.equal(result.writeSites, 3);
});

test("rejects console writes, direct fd writes, aliases, destructuring and non-frame stdout writes", (t) => {
  const cases = {
    "console.ts": "console.debug(1);",
    "fd.mjs": "fs.writeSync(1, \"x\");",
    "bracket.js": "process[\"stdout\"].write(\"x\");",
    "globalThis.ts": "globalThis.process.stdout.write(\"x\");",
    "optional.ts": "process?.stdout?.write(\"x\");",
    "globalThisBracket.ts": "globalThis[\"process\"].stdout.write(\"x\");",
    "alias.ts": "const out = process.stdout;\nout.write(\"x\");",
    "destructure.ts": "const { stdout } = process;\nstdout.write(\"x\");",
    "destructureAssign.ts": "({ stdout } = process);",
    "plain.ts": "process.stdout.write(\"oops\");",
    "spaced.ts": "process . stdout . write(\"oops\");",
    "objectLiteral.ts": "process.stdout.write(JSON.stringify({ log: \"oops\" }) + \"\\n\");",
    "extraExpr.ts": "process.stdout.write(JSON.stringify(frame) + \"\\n\" + extra);",
  };
  for (const [name, content] of Object.entries(cases)) {
    const result = checkBridgeStdoutTree(makeTree(t, { [name]: content }));
    assert.equal(result.violations.length > 0, true, name + " must be rejected");
  }
});

test("rejects a symlink to offending source and a broken symlink", (t) => {
  const root = makeTree(t, { "index.ts": "process.stdout.write(JSON.stringify(frame) + \"\\n\");\n" });
  const bridgeDir = join(root, "apps", "mcp", "src", "bridge");
  const outside = join(root, "outside.ts");
  writeFileSync(outside, "console.log(1);\n", "utf8");
  try {
    symlinkSync(outside, join(bridgeDir, "linked.ts"), "file");
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("symlinks need elevated privileges on this host");
      return;
    }
    throw error;
  }
  const result = checkBridgeStdoutTree(root);
  assert.match(result.violations.join("\n"), /linked\.ts:1 — console write/);

  const rootBroken = makeTree(t, { "index.ts": "process.stdout.write(JSON.stringify(frame) + \"\\n\");\n" });
  const brokenLink = join(rootBroken, "apps", "mcp", "src", "bridge", "broken.ts");
  try {
    symlinkSync(join(rootBroken, "missing.ts"), brokenLink, "file");
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("symlinks need elevated privileges on this host");
      return;
    }
    throw error;
  }
  const brokenResult = checkBridgeStdoutTree(rootBroken);
  assert.match(brokenResult.violations.join("\n"), /broken\.ts — broken symlink/);
});

test("reports a missing or non-directory bridge path", (t) => {
  const missing = checkBridgeStdoutTree(makeTree(t, null));
  assert.match(missing.violations.join("\n"), /missing: the bridge owns the only stdout writer/);

  const root = makeTree(t, null);
  mkdirSync(join(root, "apps", "mcp", "src"), { recursive: true });
  writeFileSync(join(root, "apps", "mcp", "src", "bridge"), "not a directory", "utf8");
  const notDir = checkBridgeStdoutTree(root);
  assert.match(notDir.violations.join("\n"), /must be a directory/);
});

test("fails when the bridge has no stdout write site", (t) => {
  const result = checkBridgeStdoutTree(makeTree(t, { "index.ts": "export const x = 1;\n" }));
  assert.match(result.violations.join("\n"), /has no stdout write site/);
});
