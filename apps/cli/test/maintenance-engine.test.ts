import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pendingTeardowns, runTeardown } from "@anysearch-cli/store";
import { runEntity } from "../src/commands/entity.js";
import { runRelation } from "../src/commands/relation.js";

// `docs` exists only in the repo-root domains/ tree, which only the CLI's
// domains chain reaches: a command that loses that chain cannot build it.
const dir = mkdtempSync(join(tmpdir(), "ans-maintenance-"));
const KEYS = ["ANS_DB_PATH", "ANS_DOMAIN", "ANS_DOMAINS_DIR"];
const previous: Record<string, string | undefined> = {};
for (const key of KEYS) previous[key] = process.env[key];
process.env.ANS_DB_PATH = join(dir, "cli.db");
process.env.ANS_DOMAIN = "docs";
delete process.env.ANS_DOMAINS_DIR;

test.after(() => {
  for (const key of KEYS) {
    const value = previous[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
});

for (const [name, run] of [["entity", runEntity], ["relation", runRelation]] as const) {
  test(`ans ${name} builds through the CLI engine shell`, async () => {
    const before = pendingTeardowns();
    const code = await run(["definitely-not-a-subcommand"]);
    try {
      assert.equal(code, 2);
      assert.ok(pendingTeardowns() > before, "the command registered the shell's engine for exit teardown");
    } finally {
      runTeardown();
    }
  });
}
