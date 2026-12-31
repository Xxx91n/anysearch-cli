// #1124: idle exit for the shared MCP daemon (spec #1120 §2.7).
//
// Pins the public seams the daemon leans on: ANS_MCP_IDLE_MS parsing, the
// upgrade pause check, activity/guard handling of the idle timer, and the
// exact shutdown order.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_MCP_IDLE_MS, parseIdleMs } from "../src/idle-ms.js";
import {
  hasUpgradePauseRecord,
  notifyIdleActivity,
  runIdleShutdown,
  startIdleExit,
  waitForActiveZero,
} from "../src/idle-exit.js";

test("parseIdleMs: 30-minute default, 0 disables, blank is unset, bad values fall back and warn once", () => {
  const lines: string[] = [];
  const write = (line: string) => { lines.push(line); };
  assert.equal(DEFAULT_MCP_IDLE_MS, 1_800_000, "Phase 2c HTTP default is 30 minutes");
  assert.equal(parseIdleMs(undefined, DEFAULT_MCP_IDLE_MS, write), 1_800_000);
  assert.equal(parseIdleMs("", DEFAULT_MCP_IDLE_MS, write), 1_800_000);
  assert.equal(parseIdleMs("   ", DEFAULT_MCP_IDLE_MS, write), 1_800_000);
  assert.equal(parseIdleMs("0", DEFAULT_MCP_IDLE_MS, write), 0, "0 is valid and disables");
  assert.equal(parseIdleMs("250", DEFAULT_MCP_IDLE_MS, write), 250);
  assert.deepEqual(lines, [], "unset, blank and valid values are silent");

  for (const bad of ["abc", "-1", "-0.5", "0.5", "1.5", "NaN", "Infinity", "-Infinity", "1e309", "2147483648"]) {
    lines.length = 0;
    assert.equal(parseIdleMs(bad, DEFAULT_MCP_IDLE_MS, write), 1_800_000, bad + " falls back to the default");
    assert.equal(lines.length, 1, bad + " warns once");
    assert.match(lines[0]!, /ANS_MCP_IDLE_MS=/);
    assert.match(lines[0]!, /using 1800000ms/);
  }

  lines.length = 0;
  assert.equal(parseIdleMs("oops", 5000, write), 5000, "falls back to the passed default");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /using 5000ms/);
});

test("hasUpgradePauseRecord reads the CLI pause record; corrupt files read as absent", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-idle-pause-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv;
  assert.equal(hasUpgradePauseRecord(env), false, "no record");

  const path = join(home, ".ans", ".upgrade-pause.json");
  mkdirSync(join(home, ".ans"), { recursive: true });
  const valid = {
    version: 1,
    gateId: "upgrade-1",
    gateOpenedAt: null,
    drainedAt: new Date().toISOString(),
    from: { buildId: null, version: "0.0.0", commit: null, builtAt: null },
  };
  writeFileSync(path, JSON.stringify(valid), "utf8");
  assert.equal(hasUpgradePauseRecord(env), true, "a valid pause record blocks idle exit");

  writeFileSync(path, "{not json", "utf8");
  assert.equal(hasUpgradePauseRecord(env), false, "corrupt JSON reads as absent");
  writeFileSync(path, JSON.stringify({ ...valid, version: 2 }), "utf8");
  assert.equal(hasUpgradePauseRecord(env), false, "wrong version reads as absent");
  writeFileSync(path, JSON.stringify({ version: 1, gateId: "g" }), "utf8");
  assert.equal(hasUpgradePauseRecord(env), false, "partial record reads as absent");
  writeFileSync(path, JSON.stringify({ ...valid, from: {} }), "utf8");
  assert.equal(hasUpgradePauseRecord(env), false, "a malformed BuildStamp reads as absent");
});

function idleOptions(overrides: Partial<Parameters<typeof startIdleExit>[0]> = {}) {
  return {
    idleMs: 100,
    activeCount: () => 0,
    lateSettlementPending: () => false,
    upgradePaused: () => false,
    shutdown: () => {},
    ...overrides,
  };
}

test("startIdleExit fires once the idle window elapses", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({ shutdown: () => { fired += 1; } }));
  t.mock.timers.tick(99);
  assert.equal(fired, 0, "not before the window");
  t.mock.timers.tick(1);
  assert.equal(fired, 1, "fires when the window elapses");
  assert.equal(watch.shuttingDown, true);
  t.mock.timers.tick(5000);
  assert.equal(fired, 1, "shutdown runs once");
  watch.stop();
});

test("a throwing guard does not crash the timer and keeps polling", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let activeCalls = 0;
  let upgradedCalls = 0;
  let fired = 0;
  let activeShouldThrow = true;
  const watch = startIdleExit(idleOptions({
    activeCount: () => {
      activeCalls += 1;
      if (activeShouldThrow) throw new Error("counter broke");
      return 0;
    },
    upgradePaused: () => {
      upgradedCalls += 1;
      if (upgradedCalls === 1) throw new Error("gate unreadable");
      return false;
    },
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "a throwing activeCount fails safe and reschedules");
  assert.equal(activeCalls, 1);
  activeShouldThrow = false;
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "a throwing upgradePaused also fails safe and reschedules");
  assert.equal(activeCalls, 2);
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "shutdown runs once the guards stop throwing");
  watch.stop();
});

test("a throwing late-settlement guard still gets one idle cycle of grace", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    lateSettlementPending: () => { throw new Error("counter broke"); },
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "the unreadable late counter gets one grace cycle");
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "the grace is not renewed");
  watch.stop();
});

test("activity notifications reach every live watch, and a stopped watch is dropped", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let first = 0;
  let second = 0;
  const one = startIdleExit(idleOptions({ shutdown: () => { first += 1; } }));
  const two = startIdleExit(idleOptions({ shutdown: () => { second += 1; } }));
  t.mock.timers.tick(60);
  notifyIdleActivity();
  t.mock.timers.tick(60);
  assert.equal(first, 0, "the first watch was touched");
  assert.equal(second, 0, "the second watch was touched too");
  one.stop();
  t.mock.timers.tick(41);
  assert.equal(first, 0, "a stopped watch never fires");
  assert.equal(second, 1, "the other watch still fires on its own timer");
  notifyIdleActivity();
  t.mock.timers.tick(100);
  assert.equal(first, 0);
  assert.equal(second, 1);
  two.stop();
});

test("startIdleExit with idleMs 0 is inert", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({ idleMs: 0, shutdown: () => { fired += 1; } }));
  t.mock.timers.tick(60000);
  assert.equal(fired, 0);
  assert.equal(watch.shuttingDown, false);
  watch.stop();
});

test("activity (touch) restarts the countdown", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({ shutdown: () => { fired += 1; } }));
  t.mock.timers.tick(60);
  watch.touch();
  t.mock.timers.tick(60);
  assert.equal(fired, 0, "the window restarted at touch");
  t.mock.timers.tick(40);
  assert.equal(fired, 1, "fires one window after the last activity");
  watch.stop();
});

test("in-flight activity blocks exit and the daemon exits after it clears", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let active = 2;
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    activeCount: () => active,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "never exits while activity is in flight");
  active = 0;
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "exits once the next window passes with active=0");
  watch.stop();
});

test("an upgrade gate or pause keeps the daemon alive until it clears", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let paused = true;
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    upgradePaused: () => paused,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "no exit while the gate/pause exists");
  paused = false;
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "exits on the next window after the gate/pause clears");
  watch.stop();
});

test("a pending late settlement gets exactly one idle cycle of grace", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let late = true;
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    lateSettlementPending: () => late,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "first window defers one idle cycle");
  assert.equal(watch.shuttingDown, false);
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "still pending after the grace: exits anyway");
  watch.stop();
});

test("activity during the late-settlement grace clears the grace", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    lateSettlementPending: () => true,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "grace consumed");
  watch.touch();
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "a fresh idle window gets its own grace");
  t.mock.timers.tick(100);
  assert.equal(fired, 1);
  watch.stop();
});

test("a different disk build exits only after two consecutive checks of the same id", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    changedBuildId: () => "0.2.0+cbefccab",
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "one sighting of a new build waits one idle cycle");
  assert.equal(watch.shuttingDown, false);
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "the second consecutive sighting exits");
  watch.stop();
});

test("a new build id changing between checks restarts the confirmation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let disk: string | null = "0.2.0+a";
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    changedBuildId: () => disk,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  disk = "0.2.0+b";
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "a different id is not the same build");
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "two consecutive sightings of b exit");
  disk = null;
  watch.stop();
});

test("activity, an unknown disk build or a gate resets the build confirmation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let disk: string | null = "0.2.0+new";
  let paused = false;
  let fired = 0;
  const watch = startIdleExit(idleOptions({
    changedBuildId: () => disk,
    upgradePaused: () => paused,
    shutdown: () => { fired += 1; },
  }));
  t.mock.timers.tick(100);
  watch.touch();
  t.mock.timers.tick(100);
  assert.equal(fired, 0, "activity clears the pending new build");
  disk = null;
  t.mock.timers.tick(100);
  assert.equal(fired, 1, "an unknown disk build is not stale: normal idle exit proceeds");
  watch.stop();

  let firedGate = 0;
  let gate = true;
  const watchGate = startIdleExit(idleOptions({
    changedBuildId: () => "0.3.0+new",
    upgradePaused: () => gate,
    shutdown: () => { firedGate += 1; },
  }));
  t.mock.timers.tick(100);
  assert.equal(firedGate, 0, "no exit while the gate/pause exists");
  gate = false;
  t.mock.timers.tick(100);
  assert.equal(firedGate, 0, "after the gate clears the first sighting is fresh");
  t.mock.timers.tick(100);
  assert.equal(firedGate, 1, "the second consecutive sighting exits");
  watchGate.stop();
});

test("stop cancels the countdown", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = 0;
  const watch = startIdleExit(idleOptions({ shutdown: () => { fired += 1; } }));
  watch.stop();
  watch.touch();
  t.mock.timers.tick(10000);
  assert.equal(fired, 0);
});

test("waitForActiveZero waits out real activity and bounds the total wait with a warning", async () => {
  let remaining = 2;
  await waitForActiveZero(() => (remaining-- > 0 ? 1 : 0), { pollMs: 1 });
  assert.equal(remaining, -1, "polled until the count reached zero");

  let timeouts = 0;
  await waitForActiveZero(() => -1, { onTimeout: () => { timeouts += 1; } });
  assert.equal(timeouts, 0, "a negative count is already settled");

  const started = Date.now();
  await waitForActiveZero(() => 1, {
    pollMs: 2,
    waitMs: 20,
    onTimeout: () => { timeouts += 1; },
  });
  assert.equal(timeouts, 1, "a stuck count warns once before continuing");
  assert.ok(Date.now() - started >= 10, "it waited before giving up on stuck activity");

  timeouts = 0;
  const throwStarted = Date.now();
  await waitForActiveZero(() => { throw new Error("counter broke"); }, {
    pollMs: 2,
    waitMs: 20,
    onTimeout: () => { timeouts += 1; },
  });
  assert.equal(timeouts, 1, "an unreadable counter is treated as active and warns once on timeout");
  assert.ok(Date.now() - throwStarted >= 10, "it waited before giving up on the unreadable counter");
});

test("runIdleShutdown keeps the spec §2.7 order", async () => {
  const calls: string[] = [];
  await runIdleShutdown({
    stopTimer: () => { calls.push("stopTimer"); },
    closeServer: async () => { calls.push("closeServer"); },
    clearDiscovery: () => { calls.push("clearDiscovery"); },
    activeCount: () => { calls.push("activeCount"); return 0; },
    waitForIdle: async () => { calls.push("waitForIdle"); },
    endProcessRecord: () => { calls.push("endProcessRecord"); },
    runTeardown: () => { calls.push("runTeardown"); },
    releaseLock: () => { calls.push("releaseLock"); },
    exit: () => { calls.push("exit"); },
  });
  assert.deepEqual(calls, [
    "stopTimer",
    "closeServer",
    "clearDiscovery",
    "activeCount",
    "endProcessRecord",
    "runTeardown",
    "releaseLock",
    "exit",
  ]);
});

test("runIdleShutdown waits for active=0 before ending the record, and a failing step never skips exit", async () => {
  const calls: string[] = [];
  let active = 1;
  await runIdleShutdown({
    stopTimer: () => { calls.push("stopTimer"); },
    closeServer: async () => { calls.push("closeServer"); throw new Error("close failed"); },
    clearDiscovery: () => { calls.push("clearDiscovery"); throw new Error("clear failed"); },
    activeCount: () => active,
    waitForIdle: async () => { calls.push("waitForIdle"); active = 0; },
    endProcessRecord: () => { calls.push("endProcessRecord"); },
    runTeardown: () => { calls.push("runTeardown"); },
    releaseLock: () => { calls.push("releaseLock"); },
    exit: () => { calls.push("exit"); },
  });
  assert.deepEqual(calls, [
    "stopTimer",
    "closeServer",
    "clearDiscovery",
    "waitForIdle",
    "endProcessRecord",
    "runTeardown",
    "releaseLock",
    "exit",
  ]);
});

test("runIdleShutdown treats an unreadable active count as still active", async () => {
  const calls: string[] = [];
  await runIdleShutdown({
    stopTimer: () => { calls.push("stopTimer"); },
    closeServer: async () => { calls.push("closeServer"); },
    clearDiscovery: () => { calls.push("clearDiscovery"); },
    activeCount: () => { throw new Error("counter broke"); },
    waitForIdle: async () => { calls.push("waitForIdle"); },
    endProcessRecord: () => { calls.push("endProcessRecord"); },
    runTeardown: () => { calls.push("runTeardown"); },
    releaseLock: () => { calls.push("releaseLock"); },
    exit: () => { calls.push("exit"); },
  });
  assert.deepEqual(calls, [
    "stopTimer",
    "closeServer",
    "clearDiscovery",
    "waitForIdle",
    "endProcessRecord",
    "runTeardown",
    "releaseLock",
    "exit",
  ]);
});
