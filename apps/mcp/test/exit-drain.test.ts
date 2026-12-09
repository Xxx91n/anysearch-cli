import assert from "node:assert/strict";
import test from "node:test";
import { pendingTeardowns, registerTeardown } from "@anysearch-cli/store";
import { registerExitDrain } from "../src/exit-drain.js";

test("both exit paths end the record first, then drain the teardown registry", () => {
  // `end()` records what the registry still holds at that moment: one tracked
  // handle, because the drain has not run yet — and must not, or the record's
  // own connection would be closed before its write.
  const calls: string[] = [];
  const record = { end: () => { calls.push("record:" + pendingTeardowns()); } };
  const dispose = registerTeardown(() => { calls.push("drain"); });
  registerExitDrain({ getRecord: () => record, reRaise: (signal) => { calls.push("raise " + signal); } });

  process.emit("SIGTERM");
  assert.deepEqual(calls, ["record:1", "drain", "raise SIGTERM"]);
  assert.equal(pendingTeardowns(), 0, "the signal path drained the registry");

  process.emit("exit");
  assert.deepEqual(calls, ["record:1", "drain", "raise SIGTERM", "record:0"], "the exit hook ends the record again; the registry was already drained");
  dispose();
});
