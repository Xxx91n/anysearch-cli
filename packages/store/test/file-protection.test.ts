import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  currentUserSid,
  fileProtectionSeam,
  resetFileProtectionForTest,
  system32Tool,
  systemRootDir,
  verifyOwnerOnly,
} from "../src/file-protection.js";

const SID = "S-1-5-21-11-22-33-500";

function sandbox(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ans-file-protection-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("system32Tool accepts a drive root and refuses a UNC or a traversal", () => {
  // Compare with `join` so the assertion is about the chosen root, not the
  // host's path separator; the function itself is only used on Windows.
  assert.equal(
    system32Tool("icacls.exe", { SystemRoot: "C:\\Windows" }),
    join("C:\\Windows", "System32", "icacls.exe"),
  );
  assert.equal(
    system32Tool("icacls.exe", { windir: "D:\\Win" }),
    join("D:\\Win", "System32", "icacls.exe"),
  );
  // A UNC share or a traversal would let another machine or a sibling directory
  // supply the binary; both fall back to the real System32.
  assert.equal(
    system32Tool("icacls.exe", { SystemRoot: "\\\\evil\\share" }),
    join("C:\\Windows", "System32", "icacls.exe"),
  );
  assert.equal(
    system32Tool("icacls.exe", { SystemRoot: "C:\\Windows\\..\\evil" }),
    join("C:\\Windows", "System32", "icacls.exe"),
  );
  assert.equal(
    system32Tool("whoami.exe", { SystemRoot: "Windows" }),
    join("C:\\Windows", "System32", "whoami.exe"),
  );
});

test("System32 roots only accept a drive-absolute path without .. (#722)", () => {
  // The root is env input, so `foo` and a `..` segment must not reach the path
  // that runs icacls; the fallback is the standard Windows root.
  assert.equal(systemRootDir({ SystemRoot: "foo" }), "C:\\Windows");
  assert.equal(systemRootDir({ SystemRoot: "C:\\Windows\\..\\x" }), "C:\\Windows");
  assert.equal(systemRootDir({ SystemRoot: "C:\\Windows\\System32\\..\\..\\x" }), "C:\\Windows");
  assert.equal(systemRootDir({ SystemRoot: "/Windows" }), "C:\\Windows");
  assert.equal(systemRootDir({}), "C:\\Windows");
  // A real absolute drive path is kept, with a trailing separator trimmed —
  // except a bare root, which keeps its separator (`C:` would be drive-relative).
  assert.equal(systemRootDir({ SystemRoot: "C:\\Custom\\" }), "C:\\Custom");
  assert.equal(systemRootDir({ SystemRoot: "C:\\" }), "C:\\");
  assert.equal(systemRootDir({ windir: "D:\\Win" }), "D:\\Win");
  // A broken SystemRoot must not shadow a good windir.
  assert.equal(systemRootDir({ SystemRoot: "foo", windir: "D:\\Win" }), "D:\\Win");
  assert.equal(systemRootDir({ SystemRoot: "C:\\Windows\\..\\x", windir: "D:\\Win" }), "D:\\Win");
});

test("SDDL: OICI on a directory is not an inherited ACE", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const dir = join(box.root, "root");
    mkdirSync(dir);
    // The old parser searched for the letter "I" and would read the "I" in
    // "OICI" as inheritance, failing a freshly protected directory.
    fileProtectionSeam.readSddl = () =>
      "D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    const result = verifyOwnerOnly(dir, SID, {}, "win32");
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: a directory ACE must carry both OI and CI", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const dir = join(box.root, "root");
    mkdirSync(dir);
    fileProtectionSeam.readSddl = () =>
      "D:PAI(A;;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    const result = verifyOwnerOnly(dir, SID, {}, "win32");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /OI\/CI/);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: a file with directory inheritance flags is rejected", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const file = join(box.root, "db");
    writeFileSync(file, "");
    fileProtectionSeam.readSddl = () => "D:PAI(A;OICI;FA;;;LA)";
    const result = verifyOwnerOnly(file, SID, {}, "win32");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /inheritance flags on a file/);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: an inherited child passes only when allowInherited is set", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const file = join(box.root, "db-wal");
    writeFileSync(file, "");
    fileProtectionSeam.readSddl = () => "D:AI(A;ID;FA;;;LA)";
    const strict = verifyOwnerOnly(file, SID, {}, "win32");
    assert.equal(strict.ok, false, "a child's AI/ID is not a protected DACL on its own");
    const inherited = verifyOwnerOnly(file, SID, { allowInherited: true }, "win32");
    assert.equal(inherited.ok, true, inherited.ok ? "" : inherited.reason);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: a broad trustee is still rejected", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const dir = join(box.root, "root");
    mkdirSync(dir);
    fileProtectionSeam.readSddl = () => "D:PAI(A;OICI;FA;;;WD)(A;OICI;FA;;;SY)";
    const result = verifyOwnerOnly(dir, SID, {}, "win32");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /WD/);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: a non-allow ACE is rejected", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const dir = join(box.root, "root");
    mkdirSync(dir);
    fileProtectionSeam.readSddl = () =>
      "D:PAI(D;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    const result = verifyOwnerOnly(dir, SID, {}, "win32");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /non-allow/);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("SDDL: a DACL that does not grant the account is rejected", () => {
  const box = sandbox();
  const previous = fileProtectionSeam.readSddl;
  try {
    const dir = join(box.root, "root");
    mkdirSync(dir);
    fileProtectionSeam.readSddl = () => "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    const result = verifyOwnerOnly(dir, SID, {}, "win32");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /does not grant this account/);
  } finally {
    fileProtectionSeam.readSddl = previous;
    box.cleanup();
  }
});

test("currentUserSid reads the SID field from whoami's CSV", () => {
  resetFileProtectionForTest();
  const previous = fileProtectionSeam.run;
  try {
    fileProtectionSeam.run = () => '"machine\\user","S-1-5-21-11-22-33-500"\r\n';
    assert.equal(currentUserSid(), SID);
  } finally {
    fileProtectionSeam.run = previous;
    resetFileProtectionForTest();
  }
});
