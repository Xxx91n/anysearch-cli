// 桥托管 daemon 的环境准备，以及启动失败退避、熔断规则的单测。
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MCP_IDLE_MS } from "../src/idle-ms.js";
import { StartupBackoff, bridgeDaemonEnv } from "../src/bridge/startup-backoff.js";

test("bridge-managed daemon env leaves unset ANS_MCP_IDLE_MS to the daemon default and normalizes explicit values", () => {
  assert.equal(DEFAULT_MCP_IDLE_MS, 1_800_000);
  const base = { PATH: "/usr/bin" };
  const unset = bridgeDaemonEnv(base);
  assert.equal("ANS_MCP_IDLE_MS" in unset, false, "an unset value is left for the daemon's own 30-minute default");
  assert.equal(unset.PATH, "/usr/bin");
  assert.equal("ANS_MCP_IDLE_MS" in base, false, "the caller's env is not mutated");

  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "0" }).ANS_MCP_IDLE_MS, "0", "explicit 0 wins");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "600" }).ANS_MCP_IDLE_MS, "600", "explicit value wins");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "  " }).ANS_MCP_IDLE_MS, "1800000", "blank falls back to the default");

  const warnings: string[] = [];
  const invalid = bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "abc" }, (line) => warnings.push(line));
  assert.equal(invalid.ANS_MCP_IDLE_MS, "1800000", "an invalid explicit value falls back to the 30-minute default");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ANS_MCP_IDLE_MS=abc/);
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "-5" }, (line) => warnings.push(line)).ANS_MCP_IDLE_MS, "1800000");
  assert.equal(
    bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "2147483648" }, (line) => warnings.push(line)).ANS_MCP_IDLE_MS,
    "1800000",
  );
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "1e3" }).ANS_MCP_IDLE_MS, "1000");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "0x10" }).ANS_MCP_IDLE_MS, "16");
  assert.equal(bridgeDaemonEnv({ ANS_MCP_IDLE_MS: "+5" }).ANS_MCP_IDLE_MS, "5");
});

test("failed starts back off 500ms to 30s and open a circuit after max attempts", () => {
  const backoff = new StartupBackoff();
  const delays: number[] = [];
  let now = 0;
  for (let i = 1; i <= 8; i++) {
    assert.deepEqual(backoff.permit(now), { allowed: true }, "attempt " + i + " is permitted");
    const failure = backoff.failed(now);
    assert.equal(failure.attempt, i);
    delays.push(failure.delayMs);
    if (i < 8) {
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

test("repeated connected calls keep the first timestamp so the stable window can complete", () => {
  const backoff = new StartupBackoff(1000);
  backoff.failed(0);
  assert.equal(backoff.permit(500).allowed, true);
  backoff.connected(500);
  backoff.connected(900);
  assert.equal(backoff.permit(1500).allowed, true);
  const fresh = backoff.failed(1500);
  assert.equal(fresh.attempt, 1, "1000ms since the first connect resets the failure history");
  assert.equal(fresh.delayMs, 500);
});

test("backoff resets only after the daemon has stayed up for the stable window", () => {
  const backoff = new StartupBackoff(1000);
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
