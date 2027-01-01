// #305: the local service is found by installation identity.
//
// The token file and the published address live under the user config root,
// not under whatever directory a hook or the server started in. These tests
// pin that layout, the env override precedence, the loopback-only record, and
// the dead-process guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SERVER_URL,
  clearServerRegistry,
  projectIndexDbPath,
  readServerRegistry,
  resolveServerEndpoint,
  resolveServerToken,
  serverRegistryPath,
  serverTokenPath,
  writeServerRegistry,
} from "../src/server/token.js";

function homeEnv(tag: string): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "ans-discovery-" + tag + "-"));
  return { home, env: { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv };
}

test("token: one file per installation, shared by every project's hook", () => {
  const { home, env } = homeEnv("token");
  try {
    assert.equal(serverTokenPath(env), join(home, ".ans", "server-token"));
    const first = resolveServerToken(env);
    assert.equal(first.generated, true);
    assert.equal(readFileSync(first.path, "utf8").trim(), first.token, "the token is persisted for the next caller");
    const second = resolveServerToken(env);
    assert.equal(second.generated, false);
    assert.equal(second.token, first.token, "a second caller reads the same token instead of minting one");
    assert.deepEqual(
      readdirSync(join(home, ".ans")).sort(),
      [".permissions.json", "server-token"],
      "publishing the token leaves no temp file behind (the permission record is the only extra)",
    );

    // A first-run file that is empty (crashed writer) is replaced, not trusted.
    writeFileSync(serverTokenPath(env), "", "utf8");
    const repaired = resolveServerToken(env);
    assert.equal(repaired.generated, true);
    assert.ok(readFileSync(serverTokenPath(env), "utf8").trim().length > 0);
    assert.equal(projectIndexDbPath(env), join(home, ".ans", "project-index.db"), "the shared index lives in the data root");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "token: Windows gives the published file an owner-only DACL",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const { home, env } = homeEnv("token-acl");
    try {
      const resolved = resolveServerToken(env);
      const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
      const listed = execFileSync(icacls, [resolved.path], { encoding: "utf8", windowsHide: true });
      assert.doesNotMatch(listed, /\(I\)/, "the token must not inherit an ACE: " + listed);
      assert.doesNotMatch(listed, /BUILTIN\\Users|Authenticated Users|Everyone/i, listed);
      assert.match(listed, /\(F\)/, "the token grants full control: " + listed);
      assert.match(listed, /SYSTEM/i, listed);
      assert.match(listed, /Administrators/i, listed);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("endpoint: explicit env, then the published address, then the default", () => {
  const { home, env } = homeEnv("endpoint");
  try {
    assert.equal(resolveServerEndpoint(env).source, "default");
    assert.equal(resolveServerEndpoint(env).url, DEFAULT_SERVER_URL);

    writeServerRegistry("http://127.0.0.1:45678", env);
    const published = resolveServerEndpoint(env);
    assert.equal(published.source, "registry");
    assert.equal(published.url, "http://127.0.0.1:45678");
    assert.equal(published.token, resolveServerToken(env).token);

    const withEnv = { ...env, ANS_SERVER_URL: "http://127.0.0.1:45679/", ANS_SERVER_TOKEN: "env-token" } as NodeJS.ProcessEnv;
    const explicit = resolveServerEndpoint(withEnv);
    assert.equal(explicit.source, "env");
    assert.equal(explicit.url, "http://127.0.0.1:45679", "trailing slash is trimmed");
    assert.equal(explicit.token, "env-token", "an explicit token wins without reading the file");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("published address: loopback only, and a dead owner is ignored", () => {
  const { home, env } = homeEnv("registry");
  try {
    assert.throws(() => writeServerRegistry("http://example.com:1234", env), /loopback/);
    writeServerRegistry("http://127.0.0.1:45680", env);
    const entry = readServerRegistry(env);
    assert.equal(entry?.url, "http://127.0.0.1:45680");
    assert.equal(entry?.pid, process.pid);

    // A record whose process is gone must not keep pointing callers at a port
    // nobody listens on.
    writeFileSync(serverRegistryPath(env), JSON.stringify({ url: "http://127.0.0.1:45681", pid: 2147483646 }), "utf8");
    assert.equal(readServerRegistry(env), null);
    assert.equal(resolveServerEndpoint(env).source, "default");

    writeServerRegistry("http://127.0.0.1:45682", env);
    clearServerRegistry(env);
    assert.equal(readServerRegistry(env), null, "our own record is removed on shutdown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("published address: a probe that cannot classify the pid keeps the record", () => {
  // #570: only ESRCH proves the owner is gone. A probe that fails for another
  // reason (EPERM, ERR_INVALID_ARG_TYPE, an odd Windows fault) says nothing
  // about the process, so dropping the record would send callers to a port
  // nobody listens on while the server is still running.
  const { home, env } = homeEnv("registry-unconfirmed");
  const realKill = process.kill;
  try {
    writeServerRegistry("http://127.0.0.1:45683", env);
    const unconfirmable: typeof process.kill = (pid, signal) => {
      if (pid === process.pid && signal === 0) {
        throw Object.assign(new Error("probe could not classify this pid"), { code: "ERR_INVALID_ARG_TYPE" });
      }
      return realKill(pid, signal);
    };
    process.kill = unconfirmable;
    assert.equal(readServerRegistry(env)?.url, "http://127.0.0.1:45683",
      "an unconfirmable probe keeps the live server's address");
    assert.equal(resolveServerEndpoint(env).source, "registry");
  } finally {
    process.kill = realKill;
    rmSync(home, { recursive: true, force: true });
  }
});

test("published address: writes via a unique temp file without touching a fixed .tmp sibling", () => {
  const { home, env } = homeEnv("registry-unique-tmp");
  try {
    const target = serverRegistryPath(env);
    const fixedTmp = target + ".tmp";
    writeServerRegistry("http://127.0.0.1:45684", env);
    writeFileSync(fixedTmp, "sentinel", "utf8");

    writeServerRegistry("http://127.0.0.1:45685", env);

    assert.equal(readServerRegistry(env)?.url, "http://127.0.0.1:45685");
    assert.equal(existsSync(fixedTmp), true, "a pre-existing fixed .tmp file must not be overwritten or renamed");
    assert.equal(readFileSync(fixedTmp, "utf8"), "sentinel");
    assert.deepEqual(
      readdirSync(join(home, ".ans")).sort(),
      [".permissions.json", "server.json", "server.json.tmp"],
      "no stray unique temp files remain after writeServerRegistry (permission record is the only extra)",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("published address: ANS_SERVER_REGISTRY override does not touch ~/.ans", () => {
  const { home, env } = homeEnv("registry-override");
  try {
    const override = join(home, "custom", "server.json");
    writeServerRegistry("http://127.0.0.1:45686", { ...env, ANS_SERVER_REGISTRY: override });
    assert.equal(readServerRegistry({ ...env, ANS_SERVER_REGISTRY: override })?.url, "http://127.0.0.1:45686");
    assert.equal(existsSync(join(home, ".ans")), false, "override path must not create ~/.ans");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "published address: server.json inherits the owner-only ~/.ans ACL on Windows",
  { skip: process.platform !== "win32" ? "Windows ACLs are only real on Windows" : false },
  () => {
    const { home, env } = homeEnv("registry-acl");
    try {
      const path = writeServerRegistry("http://127.0.0.1:45687", env);
      const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
      const rootListed = execFileSync(icacls, [join(home, ".ans")], { encoding: "utf8", windowsHide: true });
      assert.doesNotMatch(rootListed, /\(I\)/, "user root must disable broad inheritance: " + rootListed);
      const listed = execFileSync(icacls, [path], { encoding: "utf8", windowsHide: true });
      assert.doesNotMatch(listed, /BUILTIN\\Users|Authenticated Users|Everyone/i, listed);
      assert.match(listed, /SYSTEM/i, listed);
      assert.match(listed, /Administrators/i, listed);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
