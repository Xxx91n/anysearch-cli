import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { test } from "node:test";
import { ensureOwnerOnlyDb } from "../src/db-perms.js";
import { applyOwnerOnly, currentUserSid, fileProtectionSeam, resetFileProtectionForTest } from "../src/file-protection.js";
import { ensureUserRootProtected, resetUserRootProtectionForTest } from "../src/user-root-permissions.js";

const SIDECARS = ["-wal", "-shm", "-journal"];

function sandbox(): { root: string; home: string; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ans-db-perms-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home, env: { USERPROFILE: home, HOME: home }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test(
  "POSIX: the directory is 0700 when this call creates it and the DB is 0600",
  { skip: process.platform === "win32" ? "POSIX mode bits are the boundary only off Windows" : false },
  () => {
    const box = sandbox();
    const db = join(box.home, ".ans", "anysearch.db");
    try {
      ensureOwnerOnlyDb(db, box.env);
      assert.equal(statSync(join(box.home, ".ans")).mode & 0o777, 0o700);
      assert.equal(statSync(db).mode & 0o777, 0o600);
    } finally { box.cleanup(); }
  },
);

test(
  "POSIX: -wal, -shm and -journal are all 0600",
  { skip: process.platform === "win32" ? "POSIX mode bits are the boundary only off Windows" : false },
  () => {
    const box = sandbox();
    const db = join(box.home, ".ans", "anysearch.db");
    try {
      mkdirSync(join(box.home, ".ans"), { recursive: true });
      writeFileSync(db, "");
      for (const suffix of SIDECARS) writeFileSync(db + suffix, "");
      ensureOwnerOnlyDb(db, box.env);
      assert.equal(statSync(db).mode & 0o777, 0o600);
      for (const suffix of SIDECARS) {
        assert.equal(statSync(db + suffix).mode & 0o777, 0o600, suffix + " was missed");
      }
    } finally { box.cleanup(); }
  },
);

function icacls(): string {
  return join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
}

function savedSddl(path: string): string {
  const tmp = join(tmpdir(), "ans-test-acl-" + randomBytes(6).toString("hex") + ".acl");
  try {
    execFileSync(icacls(), [toNamespacedPath(resolve(path)), "/save", tmp], { windowsHide: true });
    const text = readFileSync(tmp).toString("utf16le");
    return text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("D:") && line.includes("(")) ?? "";
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The trustee of each ACE, by literal SID or a two-letter alias. */
function trustees(sddl: string): string[] {
  return Array.from(sddl.matchAll(/\((?:[^)]*;){5}([^)]*)\)/g)).map((match) => match[1]!.toUpperCase());
}

function allowedTrustees(): Set<string> {
  return new Set([currentUserSid().toUpperCase(), "LA", "BA", "SY"]);
}

test(
  "Windows: the user root is a protected (OI)(CI) DACL and the DB sidecars inherit it",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const box = sandbox();
    const root = join(box.home, ".ans");
    const db = join(root, "anysearch.db");
    try {
      resetUserRootProtectionForTest();
      resetFileProtectionForTest();
      ensureOwnerOnlyDb(db, box.env);

      const rootSddl = savedSddl(root);
      assert.match(rootSddl, /^D:[A-Z]*P/, "the root DACL must be protected: " + rootSddl);
      assert.ok(rootSddl.includes("OI") && rootSddl.includes("CI"), "the root must inherit: " + rootSddl);
      const allowed = allowedTrustees();
      for (const trustee of trustees(rootSddl)) {
        assert.ok(allowed.has(trustee), "unexpected trustee " + trustee + " in " + rootSddl);
      }

      // SQLite creates these later, by name, inside the directory. Creating them
      // directly exercises the same inheritance the sidecars get.
      for (const suffix of ["", ...SIDECARS]) {
        const path = db + suffix;
        writeFileSync(path, "");
        const sddl = savedSddl(path);
        assert.match(sddl, /^D:AI/, "the child must inherit: " + sddl);
        for (const trustee of trustees(sddl)) {
          assert.ok(allowed.has(trustee), "unexpected trustee " + trustee + " in " + sddl);
        }
      }
    } finally {
      box.cleanup();
    }
  },
);

test(
  "Windows: an explicit Everyone grant on the root is removed",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const box = sandbox();
    const root = join(box.home, ".ans");
    try {
      resetUserRootProtectionForTest();
      resetFileProtectionForTest();
      mkdirSync(root, { recursive: true });
      execFileSync(icacls(), [root, "/grant", "*S-1-1-0:(R)"], { windowsHide: true });
      assert.ok(savedSddl(root).includes("WD") || savedSddl(root).includes("S-1-1-0"), "the seed worked");

      const result = ensureUserRootProtected(box.env, () => {}, { force: true });
      assert.equal(result.ok, true, result.ok ? "" : result.reason);
      const sddl = savedSddl(root);
      assert.ok(!trustees(sddl).some((trustee) => trustee === "WD" || trustee === "S-1-1-0"), sddl);
    } finally { box.cleanup(); }
  },
);

test(
  "Windows: a path longer than 260 characters is accepted by icacls",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const box = sandbox();
    try {
      let dir = box.root;
      while (dir.length < 280) dir = join(dir, "segment-" + "x".repeat(24));
      mkdirSync(dir, { recursive: true });
      assert.ok(dir.length > 260, "the fixture must exceed MAX_PATH");
      const result = applyOwnerOnly(dir, "directory");
      assert.equal(result.ok, true, result.ok ? "" : result.reason);
    } finally { box.cleanup(); }
  },
);

test("a healthy permission record is a hot path: no whoami/icacls on the next call", () => {
  const box = sandbox();
  const db = join(box.home, ".ans", "anysearch.db");
  try {
    resetUserRootProtectionForTest();
    resetFileProtectionForTest();
    ensureOwnerOnlyDb(db, box.env);
    let calls = 0;
    const previousRun = fileProtectionSeam.run;
    fileProtectionSeam.run = () => {
      calls++;
      return "";
    };
    try {
      ensureOwnerOnlyDb(db, box.env);
    } finally {
      fileProtectionSeam.run = previousRun;
    }
    assert.equal(calls, 0, "a matching record must not spawn whoami/icacls");
  } finally { box.cleanup(); }
});
