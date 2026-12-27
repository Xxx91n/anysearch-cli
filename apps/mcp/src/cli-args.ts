// Strict argument parsing for the MCP entry (`ans-mcp` and the `ans mcp`
// launcher route).
//
// Design: unknown flags, bad transport/port values and conflicting mode flags
// are usage errors (exit 2) — instead of silently falling back to stdio/3001.
// `--bridge` and `--daemon` are recognised now so their conflicts fail early;
// the modes themselves land in later Phase 2 tickets.
import { parseDecimalInt } from "@anysearch-cli/retriever/num";

export type McpTransport = "stdio" | "http";

export interface McpOptions {
  transport: McpTransport;
  port: number;
  bridge: boolean;
  daemon: boolean;
  help: boolean;
}

export type McpArgsResult =
  | { ok: true; options: McpOptions }
  | { ok: false; error: string };

export const MCP_USAGE =
  "Usage: ans-mcp [options]\n\n" +
  "Options:\n" +
  "  --transport stdio|http  Transport mode (default: stdio)\n" +
  "  --port <n>             HTTP port (default: 3001)\n" +
  "  --bridge               Thin stdio bridge (reserved)\n" +
  "  --daemon               Shared HTTP daemon (reserved)\n" +
  "  --help, -h             Print this help\n" +
  "  --version, -v          Print version\n";

export function parseMcpArgs(argv: readonly string[]): McpArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { ok: true, options: { transport: "stdio", port: 3001, bridge: false, daemon: false, help: true } };
  }

  let transport: McpTransport = "stdio";
  let transportSet = false;
  let port = 3001;
  let bridge = false;
  let daemon = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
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
      if (parsed === undefined) {
        return { ok: false, error: "--port requires an integer between 1 and 65535" };
      }
      if (parsed < 1 || parsed > 65535) {
        return { ok: false, error: "--port must be between 1 and 65535 (got " + String(value) + ")" };
      }
      port = parsed;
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

  return { ok: true, options: { transport, port, bridge, daemon, help: false } };
}
