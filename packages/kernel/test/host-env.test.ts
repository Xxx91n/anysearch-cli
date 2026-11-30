// #710 acceptance — the environment one assembly sees is one frozen snapshot.
// The constructor is pure; only captureHostEnv reads process globals.

import { test } from "node:test";
import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { captureHostEnv, makeHostEnv } from "../src/host-env";

test("makeHostEnv aligns the home keys and freezes the snapshot", () => {
  const input = { PATH: "/bin", HOME: "/old", USERPROFILE: "/old" };
  const host = makeHostEnv({ env: input, cwd: "/project", home: "/new" });
  assert.equal(host.home, "/new");
  assert.equal(host.cwd, "/project");
  assert.equal(host.env.HOME, "/new");
  assert.equal(host.env.USERPROFILE, "/new");
  assert.equal(host.env.PATH, "/bin");

  input.HOME = "/mutated";
  assert.equal(host.env.HOME, "/new", "the snapshot does not follow the caller's object");
  assert.ok(Object.isFrozen(host.env), "the env snapshot is frozen");
});

test("makeHostEnv refuses to invent a home", () => {
  assert.throws(
    () => makeHostEnv({ env: { PATH: "/bin" }, cwd: "/project" }),
    /HostEnv requires home/,
  );
});

test("makeHostEnv treats an empty home key as absent", () => {
  const host = makeHostEnv({ env: { HOME: "/home", USERPROFILE: "" }, cwd: "/project" });
  assert.equal(host.home, "/home");
  assert.equal(host.env.USERPROFILE, "/home");
});

test("captureHostEnv treats whitespace-only home names as absent", () => {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const expected = userInfo().homedir;
  process.env.HOME = "   ";
  process.env.USERPROFILE = " ";
  try {
    const host = captureHostEnv();
    assert.equal(host.home, expected, "falls back to the OS account home instead of throwing");
    assert.equal(host.env.HOME, host.home);
    assert.equal(host.env.USERPROFILE, host.home);
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previous.USERPROFILE;
  }
});

test("captureHostEnv stops seeing process.env writes", () => {
  const before = process.env.ANS_715_HOST_PROBE;
  process.env.ANS_715_HOST_PROBE = "captured";
  const host = captureHostEnv();
  process.env.ANS_715_HOST_PROBE = "after";
  assert.equal(host.env.ANS_715_HOST_PROBE, "captured");
  if (before === undefined) delete process.env.ANS_715_HOST_PROBE;
  else process.env.ANS_715_HOST_PROBE = before;
});
