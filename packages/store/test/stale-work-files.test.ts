// The pid segment of a work name is a plain decimal. Number() would read "1e3"
// as 1000 and "0x10" as 16, and a live process at that number keeps a dead run's
// file forever.
import assert from "node:assert/strict";
import test from "node:test";
import { workFileOwnerIsLive } from "../src/stale-work-files";

test("a hex or exponent segment is not read as a pid", () => {
  const owner = workFileOwnerIsLive(".tmp");
  for (const name of ["config.toml.1e3.tmp", "config.toml.0x10.tmp", "config.toml..tmp"]) {
    assert.equal(owner(name), false, name);
  }
});

test("the current process does not protect its own work name", () => {
  assert.equal(workFileOwnerIsLive(".tmp")("config.toml." + process.pid + ".tmp"), false);
});
