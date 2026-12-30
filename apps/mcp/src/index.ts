#!/usr/bin/env node
// anysearch MCP server entry.
// The product CLI routes `ans mcp` into this entry in the same process.
//
// Design: parse arguments and dispatch before loading the server modules —
// `--bridge` loads only Node builtins and builtins-only store/kernel subpaths
// (#1127), and `--help` loads no server code at all. Static imports cannot
// work here: ESM loads them before the mode is known, which would pull the
// engine/SQLite/HTTP modules into bridge and help runs (issue #1120,
// "Phase 3：入口装配拆分 + HTTP-only 依赖懒加载" section).
import { MCP_USAGE, parseMcpArgs } from "./cli-args.js";

async function entry(): Promise<void> {
  const parsed = parseMcpArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write("ans-mcp: " + parsed.error + "\n" + MCP_USAGE);
    process.exitCode = 2;
    return;
  }
  const options = parsed.options;
  if (options.command === "status") {
    if (options.help) {
      process.stderr.write(MCP_USAGE);
      process.exitCode = 0;
      return;
    }
    // Diagnostic only: no process record, no DB write, no token mint.
    const { runMcpStatus } = await import("./status.js");
    process.exitCode = await runMcpStatus({ env: process.env });
    return;
  }
  if (options.help) {
    process.stderr.write(MCP_USAGE);
    process.exitCode = 0;
    return;
  }
  if (options.bridge) {
    const { runBridge } = await import("./bridge/index.js");
    await runBridge();
    return;
  }
  const { runServer } = await import("./entry-server.js");
  await runServer(options);
}

entry().catch((error) => {
  process.stderr.write(
    "anysearch MCP server error: " + (error instanceof Error ? error.message : String(error)) + "\n",
  );
  process.exit(1);
});
