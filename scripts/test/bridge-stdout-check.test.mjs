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

function linkOrSkip(t, target, link, type) {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("symlinks need elevated privileges on this host");
      return false;
    }
    throw error;
  }
}

const VALID_FRAME = "process.stdout.write(JSON.stringify(frame) + \"\\n\");\n";

test("the real bridge passes the stdout gate", () => {
  const result = checkBridgeStdoutTree(repoRoot);
  assert.deepEqual(result.violations, []);
});

test("accepts JSON-RPC frame writers with common callbacks and lifecycle hooks", (t) => {
  const root = makeTree(t, {
    "index.ts": [
      "// Do not use console.log here.",
      "const help = \"console.log is forbidden\";",
      "function matcher() { return /console.log/; }",
      "const arrow = () => /console.log/;",
      "process.stdout.on(\"error\", () => {});",
      "process.stdout.off(\"error\", () => {});",
      "if (process.stdout.writableLength > 0) process.stdout.once(\"drain\", () => {});",
      "process.stdout.write(JSON.stringify(frame) + \"\\n\", onFrameWritten);",
      "process.stdout.write(JSON.stringify(frame) + \"\\n\", () => {});",
      "process.stdout.write(JSON.stringify(buildFrame()) + \"\\n\");",
      "process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\", id, result }) + \"\\n\");",
    ].join("\n"),
  });
  const result = checkBridgeStdoutTree(root);
  assert.deepEqual(result.violations, []);
  assert.equal(result.writeSites, 4);
});

test("rejects console writes, direct fd writes, aliases, destructuring and non-frame stdout writes", (t) => {
  const cases = {
    "console.ts": ["console.debug(1);", /console write/],
    "fd.mjs": ["fs.writeSync(1, \"x\");", /direct fd write/],
    "bracket.js": ["process[\"stdout\"].write(\"x\");", /stdout write is not a JSON-RPC frame/],
    "globalThis.ts": ["globalThis.process.stdout.write(\"x\");", /stdout write is not a JSON-RPC frame/],
    "optional.ts": ["process?.stdout?.write(\"x\");", /stdout write is not a JSON-RPC frame/],
    "optionalBracket.ts": ["process?.[\"stdout\"].write(\"x\");", /stdout write is not a JSON-RPC frame/],
    "globalThisBracket.ts": ["globalThis[\"process\"].stdout.write(\"x\");", /stdout write is not a JSON-RPC frame/],
    "alias.ts": ["const out = process.stdout;\nout.write(\"x\");", /unexpected stdout reference/],
    "writeAlias.ts": ["const write = process.stdout.write;\nwrite(\"x\");", /unexpected stdout reference/],
    "destructure.ts": ["const { stdout } = process;\nstdout.write(\"x\");", /destructured stdout/],
    "destructureAssign.ts": ["({ stdout } = process);", /destructured stdout/],
    "plain.ts": ["process.stdout.write(\"oops\");", /stdout write is not a JSON-RPC frame/],
    "spaced.ts": ["process . stdout . write(\"oops\");", /stdout write is not a JSON-RPC frame/],
    "objectLiteral.ts": ["process.stdout.write(JSON.stringify({ log: \"oops\" }) + \"\\n\");", /stdout write is not a JSON-RPC frame/],
    "arrayObject.ts": ["process.stdout.write(JSON.stringify([{ log: \"x\" }]) + \"\\n\");", /stdout write is not a JSON-RPC frame/],
    "objectPlus.ts": ["process.stdout.write(JSON.stringify(frame + { log: \"x\" }) + \"\\n\");", /stdout write is not a JSON-RPC frame/],
    "objectExtra.ts": ["process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\" }) + \"\\n\" + extra);", /stdout write is not a JSON-RPC frame/],
    "extraExpr.ts": ["process.stdout.write(JSON.stringify(frame) + \"\\n\" + extra);", /stdout write is not a JSON-RPC frame/],
    "propertyReturn.ts": ["const x = obj.return / 2; console.log(1);", /console write/],
  };
  for (const [name, [content, pattern]] of Object.entries(cases)) {
    const result = checkBridgeStdoutTree(makeTree(t, { [name]: content }));
    assert.match(result.violations.join("\n"), pattern, name + " must be rejected with " + pattern);
  }
});

test("scans a symlinked source file inside the repository", (t) => {
  const root = makeTree(t, { "index.ts": VALID_FRAME });
  const bridgeDir = join(root, "apps", "mcp", "src", "bridge");
  const outside = join(root, "outside.ts");
  writeFileSync(outside, "console.log(1);\n", "utf8");
  if (!linkOrSkip(t, outside, join(bridgeDir, "linked.ts"), "file")) return;
  const result = checkBridgeStdoutTree(root);
  assert.match(result.violations.join("\n"), /linked\.ts:1 — console write/);
});

test("flags a broken symlink", (t) => {
  const root = makeTree(t, { "index.ts": VALID_FRAME });
  const brokenLink = join(root, "apps", "mcp", "src", "bridge", "broken.ts");
  if (!linkOrSkip(t, join(root, "missing.ts"), brokenLink, "file")) return;
  const result = checkBridgeStdoutTree(root);
  assert.match(result.violations.join("\n"), /broken\.ts — broken symlink/);
});

test("scans a symlinked directory inside the repository and stops symlink loops", (t) => {
  const root = makeTree(t, { "index.ts": VALID_FRAME });
  const bridgeDir = join(root, "apps", "mcp", "src", "bridge");
  const extra = join(root, "extra");
  mkdirSync(extra, { recursive: true });
  writeFileSync(join(extra, "bad.ts"), "console.log(1);\n", "utf8");
  if (!linkOrSkip(t, extra, join(bridgeDir, "linked-dir"), "dir")) return;
  const result = checkBridgeStdoutTree(root);
  assert.match(result.violations.join("\n"), /linked-dir\/bad\.ts:1 — console write/);

  const loopRoot = makeTree(t, { "index.ts": VALID_FRAME });
  const loopDir = join(loopRoot, "apps", "mcp", "src", "bridge", "loop");
  mkdirSync(loopDir, { recursive: true });
  if (!linkOrSkip(t, loopDir, join(loopDir, "back"), "dir")) return;
  const loopResult = checkBridgeStdoutTree(loopRoot);
  assert.deepEqual(loopResult.violations, []);
  assert.equal(loopResult.writeSites, 1);
});

test("rejects a symlink pointing outside the repository", (t) => {
  const root = makeTree(t, { "index.ts": VALID_FRAME });
  const outsideRoot = mkdtempSync(join(tmpdir(), "bridge-stdout-outside-"));
  t.after(() => rmSync(outsideRoot, { recursive: true, force: true }));
  mkdirSync(outsideRoot, { recursive: true });
  writeFileSync(join(outsideRoot, "bad.ts"), "console.log(1);\n", "utf8");
  const link = join(root, "apps", "mcp", "src", "bridge", "outside-dir");
  if (!linkOrSkip(t, outsideRoot, link, "dir")) return;
  const result = checkBridgeStdoutTree(root);
  assert.match(result.violations.join("\n"), /symlink points outside the repository/);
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
