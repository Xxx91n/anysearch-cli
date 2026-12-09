import assert from "node:assert/strict";
import test from "node:test";
import { pendingTeardowns, registerTeardown } from "@anysearch-cli/store";
import { registerExitDrain } from "../src/exit-drain.js";

test("both exit paths end the record, then drain the teardown registry", () => {
  const calls: string[] = [];
  const record = { end: () => { calls.push("record"); } };
  const dispose = registerTeardown(() => { calls.push("drain"); });
  registerExitDrain({ getRecord: () => record, reRaise: (signal) => { calls.push("raise " + signal); } });

  process.emit("SIGTERM");
  assert.deepEqual(calls, ["record", "drain", "raise SIGTERM"]);
  assert.equal(pendingTeardowns(), 0, "the signal path drained the registry");

  process.emit("exit");
  assert.deepEqual(calls, ["record", "drain", "raise SIGTERM", "record"], "the exit hook still ends the record");
  dispose();
});
