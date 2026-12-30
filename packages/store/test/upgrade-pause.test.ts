import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBuildStamp, readUpgradePauseRecord } from "../src/upgrade-pause";

function pauseEnv(t: { after(fn: () => void): void }): { env: NodeJS.ProcessEnv; write: (value: unknown) => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-store-upgrade-pause-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".ans");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ".upgrade-pause.json");
  return {
    env: { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv,
    write: (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8"),
  };
}

const valid = {
  version: 1,
  gateId: "upgrade-1",
  gateOpenedAt: "2026-01-02T03:04:05.000Z",
  drainedAt: "2026-01-02T03:05:05.000Z",
  from: { buildId: "0.2.0+abc", version: "0.2.0", commit: "abc", builtAt: "2026-01-01T00:00:00.000Z" },
};

test("readUpgradePauseRecord reads the env home directory and keeps string fields", (t) => {
  const { env, write } = pauseEnv(t);
  assert.equal(readUpgradePauseRecord(env), undefined, "missing file reads as absent");
  write(valid);
  assert.deepEqual(readUpgradePauseRecord(env), valid);
});

test("readUpgradePauseRecord normalizes a non-string gateOpenedAt to null", (t) => {
  const { env, write } = pauseEnv(t);
  write({ ...valid, gateOpenedAt: 123 });
  const record = readUpgradePauseRecord(env);
  assert.equal(record?.gateId, "upgrade-1");
  assert.equal(record?.gateOpenedAt, null);
});

test("readUpgradePauseRecord rejects wrong roots and missing required fields", (t) => {
  const { env, write } = pauseEnv(t);
  for (const bad of [
    [],
    ["not", "a", "record"],
    { ...valid, version: 2 },
    { ...valid, gateId: 7 },
    { ...valid, drainedAt: null },
    { ...valid, from: {} },
    { ...valid, from: { buildId: 1, version: null, commit: null, builtAt: null } },
    { ...valid, from: { buildId: null, version: null, commit: null } },
    { ...valid, from: null },
    "{not json",
  ]) {
    write(bad);
    assert.equal(readUpgradePauseRecord(env), undefined, JSON.stringify(bad) + " reads as absent");
  }
});

test("isBuildStamp accepts stamped and null fields, rejects arrays and mistyped fields", () => {
  assert.equal(isBuildStamp({ buildId: null, version: null, commit: null, builtAt: null }), true);
  assert.equal(isBuildStamp(valid.from), true);
  assert.equal(isBuildStamp([]), false);
  assert.equal(isBuildStamp(null), false);
  assert.equal(isBuildStamp({ buildId: null, version: "1", commit: null, builtAt: 1 }), false);
});
