import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileProtectionSeam, resetFileProtectionForTest } from "../src/file-protection.js";
import { resetLocalServiceTokenChecksForTest, resolveServerToken, serverTokenPath } from "../src/local-service.js";

// tokenSubject only calls whoami on Windows; on POSIX it is "" and no subprocess
// runs, so this branch needs a Windows host to exercise.
const skipNonWindows = process.platform !== "win32" ? "whoami path is Windows-only" : false;

test("a failed SID lookup is retried once per backoff window and reset clears it", { skip: skipNonWindows }, () => {
  const home = mkdtempSync(join(tmpdir(), "ans-token-check-"));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
  const tokenPath = serverTokenPath(env);
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(tokenPath, "acceptance-token\n", "utf8");
  const previousRun = fileProtectionSeam.run;
  let whoamiCalls = 0;
  try {
    resetFileProtectionForTest();
    resetLocalServiceTokenChecksForTest();
    fileProtectionSeam.run = (file, args) => {
      if (String(file).toLowerCase().includes("whoami")) {
        whoamiCalls++;
        throw new Error("whoami timed out");
      }
      return previousRun ? previousRun(file, args) : "";
    };

    // First resolve tries whoami and fails; the second stays inside the backoff
    // window and must not spawn another whoami.
    resolveServerToken(env);
    resolveServerToken(env);
    assert.equal(whoamiCalls, 1, "a repeated resolve within the backoff window must not spawn whoami");

    // The test reset forgets the memo, so the next resolve tries again.
    resetLocalServiceTokenChecksForTest();
    resolveServerToken(env);
    assert.equal(whoamiCalls, 2, "reset should allow another whoami attempt");
  } finally {
    fileProtectionSeam.run = previousRun;
    resetFileProtectionForTest();
    resetLocalServiceTokenChecksForTest();
    rmSync(home, { recursive: true, force: true });
  }
});
