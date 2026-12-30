// #1128 — bridge resilience policy: the 30-minute idle default for a
// bridge-managed daemon, and the exponential backoff / circuit breaker for
// failed daemon starts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIDGE_DAEMON_IDLE_MS,
  BRIDGE_STARTUP_BACKOFF,
  StartupBackoff,
  bridgeDaemonEnv,
} from "../src/bridge/startup-backoff.js";

test("bridge-managed daemon env defaults ANS_MCP_IDLE_MS to 30 minutes unless set", () => {
  assert.equal(BRIDGE_DAEMON_IDLE_MS, 1_800_000);
  const base = { PATH: "/usr/bin" };
  const unset = bridgeDaemonEnv(base);
  assert.equal(unset.ANS_MCP_IDLE_MS, "1800000");
  assert.equal(unset.PATH, "/usr/bin");
  assert.equal("ANS_MCP_IDLE_MS" in base, false, "the caller's env is not mutated");

  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "0" }).ANS_MCP_IDLE_MS, "0", "explicit 0 wins");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "600" }).ANS_MCP_IDLE_MS, "600", "explicit value wins");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "  " }).ANS_MCP_IDLE_MS, "1800000", "blank counts as unset");
});

test("failed starts back off 500ms to 30s and open a circuit after max attempts", () => {
  const backoff = new StartupBackoff();
  const delays: number[] = [];
  let now = 0;
  for (let i = 1; i <= BRIDGE_STARTUP_BACKOFF.maxAttempts; i++) {
    assert.deepEqual(backoff.permit(now), { allowed: true }, "attempt " + i + " is permitted");
    const failure = backoff.failed(now);
    assert.equal(failure.attempt, i);
    delays.push(failure.delayMs);
    if (i < BRIDGE_STARTUP_BACKOFF.maxAttempts) {
      assert.equal(failure.circuitOpen, false);
      const early = backoff.permit(now + 1);
      assert.equal(early.allowed, false, "requests inside the backoff window fail fast");
      if (!early.allowed) {
        assert.equal(early.waitMs, failure.delayMs - 1);
        assert.equal(early.circuitOpen, false);
      }
      now += failure.delayMs;
    } else {
      assert.equal(failure.circuitOpen, true, "the last failure opens the circuit");
    }
  }
  assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);

  const halfOpen = backoff.permit(now + 29_999);
  assert.equal(halfOpen.allowed, false, "the circuit stays open for the full cooldown");
  if (!halfOpen.allowed) assert.equal(halfOpen.circuitOpen, true);
  now += 30_000;
  assert.deepEqual(backoff.permit(now), { allowed: true }, "after cooldown one probe is allowed");
  const reopened = backoff.failed(now);
  assert.equal(reopened.circuitOpen, true, "a failed probe reopens the circuit");
  assert.equal(reopened.delayMs, 30_000);
});

test("backoff resets only after the daemon has stayed up for the stable window", () => {
  const backoff = new StartupBackoff({ ...BRIDGE_STARTUP_BACKOFF, stableMs: 1000 });
  let now = 0;
  backoff.failed(now);
  now += 500;
  assert.equal(backoff.permit(now).allowed, true);
  backoff.failed(now);
  now += 1000;
  assert.equal(backoff.permit(now).allowed, true);
  backoff.connected(now);

  // Crash before the stable window: the failure history is kept.
  now += 999;
  assert.equal(backoff.permit(now).allowed, true);
  const third = backoff.failed(now);
  assert.equal(third.attempt, 3);
  assert.equal(third.delayMs, 2000);

  now += 2000;
  assert.equal(backoff.permit(now).allowed, true);
  backoff.connected(now);
  // Stay up for the stable window: history resets to a fresh 500ms.
  now += 1000;
  assert.equal(backoff.permit(now).allowed, true);
  const fresh = backoff.failed(now);
  assert.equal(fresh.attempt, 1);
  assert.equal(fresh.delayMs, 500);
});
