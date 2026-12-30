// Strict argument parsing for the MCP entry (`ans-mcp` and the `ans mcp`
// launcher route).
//
// Design: unknown flags, bad transport/port values, unknown subcommands and
// conflicting mode flags are usage errors (exit 2) — instead of silently
// falling back to stdio/3001. `--daemon` is the shared HTTP daemon mode and
// implies `--transport http`; `--bridge` is recognised so conflicting
// combinations fail before the server starts, but is not available yet.
// `status` is the read-only diagnostic subcommand and accepts no serve flags.
// All arguments are validated even when --help is present; only the
// not-implemented bridge check yields to --help.
import { parseDecimalInt } from "@anysearch-cli/retriever/num";

export type McpTransport = "stdio" | "http";

export type McpCommand = "serve" | "status";

export interface McpOptions {
  command: McpCommand;
  transport: McpTransport;
  port: number;
  /** True when the operator passed `--port`; the default port may fall back. */
  portSpecified: boolean;
  /** Shared HTTP daemon mode (implies `transport: "http"`). */
  daemon: boolean;
  help: boolean;
}

export type McpArgsResult =
  | { ok: true; options: McpOptions }
  | { ok: false; error: string };

export const MCP_USAGE =
  "Usage: ans-mcp [command] [options]\n\n" +
  "Commands:\n" +
  "  status                 Read-only status for the Active Domain (discovery, /health, entry=mcp rows, open mcp.* tasks, admission gate)\n\n" +
  "Options:\n" +
  "  --transport stdio|http  Transport mode (default: stdio)\n" +
  "  --port <n>             HTTP port (default: 3001)\n" +
  "  --bridge               Thin stdio bridge (not available yet)\n" +
  "  --daemon               Shared HTTP daemon for the Active Domain (implies http)\n" +
  "  --help, -h             Print this help\n";

export function parseMcpArgs(argv: readonly string[]): McpArgsResult {
  if (argv[0] === "status") {
    const extra = argv[1];
    if (extra !== undefined) return { ok: false, error: "unknown argument: " + extra };
    return {
      ok: true,
      options: {
        command: "status",
        transport: "stdio",
        port: 3001,
        portSpecified: false,
        daemon: false,
        help: false,
      },
    };
  }
  let transport: McpTransport = "stdio";
  let transportSet = false;
  let port = 3001;
  let portSpecified = false;
  let bridge = false;
  let daemon = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--bridge") {
      bridge = true;
      continue;
    }
    if (arg === "--daemon") {
      daemon = true;
      continue;
    }
    if (arg === "--transport") {
      const value: string | undefined = argv[++i];
      if (value !== "stdio" && value !== "http") {
        return {
          ok: false,
          error: value === undefined
            ? "--transport requires a value (stdio or http)"
            : "invalid --transport value: " + value + " (expected stdio or http)",
        };
      }
      transport = value;
      transportSet = true;
      continue;
    }
    if (arg === "--port") {
      const value: string | undefined = argv[++i];
      const parsed = value === undefined ? undefined : parseDecimalInt(value);
      if (parsed === undefined || parsed < 1 || parsed > 65535) {
        return { ok: false, error: "--port must be an integer between 1 and 65535 (got " + (value ?? "nothing") + ")" };
      }
      port = parsed;
      portSpecified = true;
      continue;
    }
    return { ok: false, error: "unknown argument: " + arg };
  }

  if (bridge && (transportSet || daemon)) {
    return { ok: false, error: "--bridge cannot be combined with --transport or --daemon" };
  }
  if (daemon && transportSet && transport !== "http") {
    return { ok: false, error: "--daemon implies --transport http; --transport stdio conflicts with it" };
  }
  if (daemon) transport = "http";
  if (help) {
    return { ok: true, options: { command: "serve", transport, port, portSpecified, daemon, help: true } };
  }
  if (bridge) {
    return { ok: false, error: "--bridge is not available yet" };
  }

  return { ok: true, options: { command: "serve", transport, port, portSpecified, daemon, help: false } };
}
