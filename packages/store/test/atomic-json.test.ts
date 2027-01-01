// Unit tests for builtins-only atomic JSON temp-file helpers (atomic-json.ts).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { uniqueTempBeside, withJsonTempFile, withJsonTempPath, writeJsonAtomic } from "../src/atomic-json.js";

function makeTempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), "ans-atomic-json-" + tag + "-"));
}

test("writeJsonAtomic: writes JSON atomically and leaves no temp file behind", () => {
  const dir = makeTempDir("ok");
  try {
    const target = join(dir, "record.json");
    writeJsonAtomic(target, { ok: true, count: 2 });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { ok: true, count: 2 });
    assert.deepEqual(readdirSync(dir), ["record.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJsonAtomic: rejects non-JSON-serializable values without creating files", () => {
  const dir = makeTempDir("undef");
  try {
    const target = join(dir, "undef.json");
    assert.throws(() => writeJsonAtomic(target, undefined), TypeError);
    assert.throws(() => writeJsonAtomic(target, () => {}), TypeError);
    assert.deepEqual(readdirSync(dir), [], "no target or temp file may be created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJsonAtomic: cleans up its temp file when rename fails", () => {
  const dir = makeTempDir("rename-fail");
  try {
    // Replacing an existing directory fails on both POSIX and Windows.
    const targetDir = join(dir, "occupied");
    mkdirSync(targetDir);
    assert.throws(() => writeJsonAtomic(targetDir, { a: 1 }));
    assert.deepEqual(readdirSync(dir), ["occupied"], "failed rename must not leak temp files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withJsonTempPath: EEXIST collision preserves the existing temp file", () => {
  const dir = makeTempDir("eexist");
  try {
    const preExisting = join(dir, ".collision.tmp");
    writeFileSync(preExisting, "other-writer", "utf8");
    assert.throws(
      () => withJsonTempPath(preExisting, { mine: true }, () => "never"),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EEXIST",
    );
    assert.equal(existsSync(preExisting), true, "EEXIST must not unlink another writer's temp file");
    assert.equal(readFileSync(preExisting, "utf8"), "other-writer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withJsonTempFile: cleans up temp file when callback throws", () => {
  const dir = makeTempDir("cb-throw");
  try {
    const target = join(dir, "lock.json");
    assert.throws(() => {
      withJsonTempFile(target, { pid: 1 }, (tmp, serialized) => {
        assert.equal(existsSync(tmp), true);
        assert.equal(serialized, '{"pid":1}');
        throw new Error("boom");
      });
    }, /boom/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uniqueTempBeside: caps long ASCII and multi-byte UTF-8 basenames safely below 255 bytes", () => {
  const dir = makeTempDir("long");
  try {
    const longAscii = join(dir, "a".repeat(235) + ".json");
    const asciiTmp = uniqueTempBeside(longAscii);
    assert.ok(Buffer.byteLength(basename(asciiTmp), "utf8") < 180, basename(asciiTmp));

    const longCjk = join(dir, "域".repeat(80) + ".json"); // 240+ UTF-8 bytes
    const cjkTmp = uniqueTempBeside(longCjk);
    assert.ok(Buffer.byteLength(basename(cjkTmp), "utf8") < 180, basename(cjkTmp));

    // Empty basename falls back to a non-empty "tmp" prefix.
    const emptyTmp = uniqueTempBeside("");
    assert.match(basename(emptyTmp), /^\.tmp\.\d+\.[0-9a-f]{12}\.tmp$/);

    // Actual write with a long-prefix temp file succeeds on disk.
    const shortTarget = join(dir, "a".repeat(160) + ".json");
    writeJsonAtomic(shortTarget, { long: true });
    assert.deepEqual(JSON.parse(readFileSync(shortTarget, "utf8")), { long: true });
    assert.deepEqual(readdirSync(dir), [basename(shortTarget)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
