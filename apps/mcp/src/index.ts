#!/usr/bin/env node
// anysearch MCP server entry.
// The product CLI routes `ans mcp` into this entry in the same process.
//
// Design: parse arguments and handle --help / --version before loading any
// server module, then load only the module for the selected mode — `--bridge`
// loads only the bridge, stdio loads only the stdio entry, HTTP loads only the
// HTTP entry. Each loader is a static string-literal dynamic import through
// loader.ts; a required load failure reports clearly, drains, and exits 1
// (issue #1120, "Phase 3：入口装配拆分 + HTTP-only 依赖懒加载" section).
import { MCP_USAGE, parseMcpArgs, type McpOptions } from "./cli-args.js";
import { loadRequired } from "./loader.js";
import { PKG_VERSION } from "./version.js";

type ServeOptions = Extract<McpOptions, { command: "serve" }>;

let activeOptions: McpOptions | undefined;

function writeRawStderr(text: string): void {
  try {
    process.stderr.write(text);
  } catch { /* dead stderr */ }
}

async function drainAfterLoadFailure(options: McpOptions | undefined): Promise<void> {
  // Only serve modes own a store lifecycle. The bridge path must not load
  // store/exit-drain (better-sqlite3), and status is diagnostic-only.
  if (options?.command !== "serve" || options.bridge) return;
  try {
    const drainExit = await loadRequired<(getRecord: () => undefined) => void>(
      "exit-drain.js",
      () => import("./exit-drain.js"),
      "drainExit",
    );
    drainExit(() => undefined);
  } catch { /* best-effort drain */ }
}

async function entry(): Promise<void> {
  const parsed = parseMcpArgs(process.argv.slice(2));
  if (!parsed.ok) {
    writeRawStderr("ans-mcp: " + parsed.error + "\n" + MCP_USAGE);
    process.exitCode = 2;
    return;
  }
  const options = parsed.options;
  activeOptions = options;
  if (options.command === "status") {
    if (options.help) {
      writeRawStderr(MCP_USAGE);
      process.exitCode = 0;
      return;
    }
    // Diagnostic only: no process record, no DB write, no token mint.
    const runMcpStatus = await loadRequired<(input: { env: NodeJS.ProcessEnv }) => Promise<number>>(
      "status.js",
      () => import("./status.js"),
      "runMcpStatus",
    );
    process.exitCode = await runMcpStatus({ env: process.env });
    return;
  }
  if (options.help) {
    writeRawStderr(MCP_USAGE);
    process.exitCode = 0;
    return;
  }
  if (options.version) {
    process.stdout.write(PKG_VERSION + "\n");
    process.exitCode = 0;
    return;
  }
  if (options.bridge) {
    const runBridge = await loadRequired<() => Promise<void>>(
      "bridge/index.js",
      () => import("./bridge/index.js"),
      "runBridge",
    );
    await runBridge();
    return;
  }
  if (options.transport === "http") {
    const runHttp = await loadRequired<(opts: ServeOptions) => Promise<void>>(
      "entry-http.js",
      () => import("./entry-http.js"),
      "runHttp",
    );
    await runHttp(options);
    return;
  }
  const runServer = await loadRequired<(opts: ServeOptions) => Promise<void>>(
    "entry-server.js",
    () => import("./entry-server.js"),
    "runServer",
  );
  await runServer(options);
}

entry().catch(async (error) => {
  writeRawStderr(
    "anysearch MCP server error: " + (error instanceof Error ? error.message : String(error)) + "\n",
  );
  await drainAfterLoadFailure(activeOptions);
  process.exit(1);
});
