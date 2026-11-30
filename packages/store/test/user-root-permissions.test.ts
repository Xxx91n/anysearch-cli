import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileProtectionSeam, resetFileProtectionForTest } from "../src/file-protection.js";
import {
  ensureUserRootProtected,
  permissionsRecordCovers,
  permissionsRecordUsable,
  resetUserRootProtectionForTest,
} from "../src/user-root-permissions.js";

const skipWindows = process.platform === "win32" ? "cache logic is platform-independent; exercised on POSIX" : false;

function sandbox(): { home: string; root: string; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-urp-"));
  const root = join(home, ".ans");
  mkdirSync(root, { mode: 0o700 });
  return { home, root, env: { USERPROFILE: home, HOME: home }, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function writeRecord(root: string, patch: Record<string, unknown> = {}): void {
  const record = {
    version: 2,
    platform: process.platform,
    user: userInfo().username,
    host: hostname(),
    roots: [root],
    ok: true,
    at: new Date(Date.now() - 1_000).toISOString(),
    ...patch,
  };
  writeFileSync(join(root, ".permissions.json"), JSON.stringify(record) + "\n");
}

test("a fresh matching record skips the pass; a missing one runs it", { skip: skipWindows }, () => {
  const box = sandbox();
  let calls = 0;
  const previous = fileProtectionSeam.verify;
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    fileProtectionSeam.verify = () => { calls++; };

    const first = ensureUserRootProtected(box.env, () => {});
    assert.equal(first.ok, true);
    assert.equal(calls, 1, "the first call runs the pass");

    writeRecord(box.root);
    const second = ensureUserRootProtected(box.env, () => {});
    assert.equal(second.ok, true);
    assert.equal(calls, 1, "a fresh matching record is trusted");
  } finally {
    fileProtectionSeam.verify = previous;
    box.cleanup();
  }
});

test("another account, host, platform or a future timestamp is not trusted", { skip: skipWindows }, () => {
  const box = sandbox();
  let calls = 0;
  const previous = fileProtectionSeam.verify;
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    fileProtectionSeam.verify = () => { calls++; };
    for (const patch of [
      { user: "someone-else" },
      { host: "another-machine" },
      { platform: "plan9" },
      { at: new Date(Date.now() + 60_000).toISOString() },
    ]) {
      calls = 0;
      writeRecord(box.root, patch);
      ensureUserRootProtected(box.env, () => {});
      assert.equal(calls, 1, "a record that is not this account/machine/time must re-run: " + JSON.stringify(patch));
    }
  } finally {
    fileProtectionSeam.verify = previous;
    box.cleanup();
  }
});

test("an expired healthy record runs the pass again", { skip: skipWindows }, () => {
  const box = sandbox();
  let calls = 0;
  const previous = fileProtectionSeam.verify;
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    fileProtectionSeam.verify = () => { calls++; };
    writeRecord(box.root, { at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() });
    ensureUserRootProtected(box.env, () => {});
    assert.equal(calls, 1);
  } finally {
    fileProtectionSeam.verify = previous;
    box.cleanup();
  }
});

test("a failure record is reused for a day but retried after", { skip: skipWindows }, () => {
  const box = sandbox();
  let calls = 0;
  const previous = fileProtectionSeam.verify;
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    fileProtectionSeam.verify = () => { calls++; };

    writeRecord(box.root, { ok: false, reason: "boom", at: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
    const fresh = ensureUserRootProtected(box.env, () => {});
    assert.equal(fresh.ok, false);
    assert.equal(fresh.reason, "boom");
    assert.equal(calls, 0, "a recent failure is not retried on every command");

    calls = 0;
    writeRecord(box.root, { ok: false, reason: "boom", at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    ensureUserRootProtected(box.env, () => {});
    assert.equal(calls, 1, "a failure older than a day is retried");
  } finally {
    fileProtectionSeam.verify = previous;
    box.cleanup();
  }
});

test("an old-version record is treated as absent", { skip: skipWindows }, () => {
  const box = sandbox();
  let calls = 0;
  const previous = fileProtectionSeam.verify;
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    fileProtectionSeam.verify = () => { calls++; };
    writeRecord(box.root, { version: 1 });
    ensureUserRootProtected(box.env, () => {});
    assert.equal(calls, 1);
  } finally {
    fileProtectionSeam.verify = previous;
    box.cleanup();
  }
});

test("no ~/.ans reports missingRoot instead of a failed pass", () => {
  const home = mkdtempSync(join(tmpdir(), "ans-urp-empty-"));
  try {
    const result = ensureUserRootProtected({ USERPROFILE: home, HOME: home }, () => {});
    assert.equal(result.ok, false);
    assert.equal(result.missingRoot, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("permissionsRecordUsable rejects an empty account or host", () => {
  const base = {
    version: 2 as const,
    platform: process.platform,
    user: userInfo().username,
    host: hostname(),
    roots: ["/tmp/x"],
    ok: true,
    at: new Date(Date.now() - 1_000).toISOString(),
  };
  assert.equal(permissionsRecordUsable(base), true);
  assert.equal(permissionsRecordUsable({ ...base, user: "" }), false);
  assert.equal(permissionsRecordUsable({ ...base, host: "" }), false);
});


test("force rewrites a widened POSIX root back to 0700", { skip: skipWindows }, () => {
  const box = sandbox();
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    chmodSync(box.root, 0o755);
    const result = ensureUserRootProtected(box.env, () => {}, { force: true });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
    assert.equal(statSync(box.root).mode & 0o777, 0o700);
  } finally {
    box.cleanup();
  }
});

test("permissionsRecordCovers requires every current root", () => {
  const box = sandbox();
  try {
    const record = {
      version: 2 as const,
      platform: process.platform,
      user: userInfo().username,
      host: hostname(),
      roots: [box.root],
      ok: true,
      at: new Date().toISOString(),
    };
    assert.equal(permissionsRecordCovers(record, [box.root]), true);
    assert.equal(permissionsRecordCovers(record, [box.root, join(box.home, ".legacy")]), false);
  } finally {
    box.cleanup();
  }
});
