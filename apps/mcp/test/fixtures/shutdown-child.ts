// Design: the shutdown probe is a spawned stdio subprocess, not a direct
// import of src/index.ts — the pending-teardown count has to be read from
// inside the process, after its own exit path ran, and only the child can do
// that. The wiring under test is the production one: createHostEngine opens the
// handles, registerMcpProcess opens the record, registerExitDrain is the entry's
// own exit hook. The entry's `registerExitDrain({` call is pinned by the
// host-engine boundary guard; its `main().catch` drain has no automated pin.
//
// The report file is written synchronously from the exit paths (an exit hook
// may only do sync I/O), so the parent can read the counts after the child is
// gone.
import { writeFileSync } from "node:fs";
import { captureHostEnv, createHostEngine } from "@anysearch-cli/kernel";
import { ansDurableDbPath, pendingTeardowns, registerTeardown } from "@anysearch-cli/store";
import { registerExitDrain } from "../../src/exit-drain.js";
import { registerMcpProcess } from "../../src/mcp-process.js";

const report = process.env.SHUTDOWN_REPORT as string;
let ended = 0;
let endedAtDrain = -1;

createHostEngine({ host: captureHostEnv(), db: "durable" });
const record = registerMcpProcess(ansDurableDbPath(), (m) => { process.stderr.write("[warn] " + m + "\n"); });
// Captured after assembly: this is what the exit path has to drain.
const pendingAtStart = pendingTeardowns();

// Registered last, so it runs last in the drain: `ended` at that moment says
// whether the record write already ran.
registerTeardown(() => { endedAtDrain = ended; });

function writeReport(): void {
  writeFileSync(report, JSON.stringify({ pendingAtStart, pending: pendingTeardowns(), ended, endedAtDrain }));
}

registerExitDrain({
  getRecord: () => ({
    end: () => {
      record.end();
      ended++;
    },
  }),
  // The signal path reports before re-raising: the default action takes the
  // process down without running exit hooks.
  reRaise: (signal) => {
    writeReport();
    process.kill(process.pid, signal);
  },
});

// Registered after registerExitDrain's own exit hook (listeners fire in
// registration order), so it records the post-drain count.
process.once("exit", writeReport);

// Hold the process open on stdin the way the stdio transport does; closing it
// is the host's normal way to end the server.
process.stdin.resume();
process.stderr.write("ready\n");
