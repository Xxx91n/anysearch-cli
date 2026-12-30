// Test-only preload: register a store teardown callback that records the drain.
import { writeFileSync } from "node:fs";
import { registerTeardown } from "../../../../packages/store/src/teardown.js";

const report = process.env.DRAIN_REPORT;
if (report) {
  registerTeardown(() => {
    writeFileSync(report, "drained\n");
  });
}
