// MCP 入口参数解析（ans-mcp 和 ans mcp）。
// 参数错了退 2，不猜默认值；status 只看状态、不带启动参数；默认命令是 serve。
// --daemon 隐含 http；--bridge 是到共享 daemon 的薄 stdio 桥；--help 也校验其它参数。
import { parseDecimalInt } from "@anysearch-cli/retriever/num";

export type McpTransport = "stdio" | "http";

export type McpOptions =
  | {
    command: "serve";
    transport: McpTransport;
    port: number;
    /** True when the operator passed `--port`; the default port may fall back. */
    portSpecified: boolean;
    /** Shared HTTP daemon mode (implies `transport: "http"`). */
    daemon: boolean;
    /** Thin stdio bridge to the shared HTTP daemon. */
    bridge: boolean;
    help: boolean;
    /** Print the package version and exit. */
    version: boolean;
  }
  | { command: "status"; help: boolean };

export type McpArgsResult =
  | { ok: true; options: McpOptions }
  | { ok: false; error: string };

/** Options for serve modes (stdio, HTTP standalone, daemon, bridge). */
export type McpServeOptions = Extract<McpOptions, { command: "serve" }>;

export const MCP_USAGE =
  "Usage: ans-mcp [command] [options]\n\n" +
  "Commands:\n" +
  "  status                 Read-only status for the current domain (no serve options); serve is the default\n\n" +
  "Options:\n" +
  "  --transport stdio|http  Transport mode (default: stdio)\n" +
  "  --port <n>             HTTP port (default: 3001)\n" +
  "  --bridge               Thin stdio bridge to the shared HTTP daemon\n" +
  "  --daemon               Shared HTTP daemon for the Active Domain (implies http)\n" +
  "  --version, -v          Print the version\n" +
  "  --help, -h             Print this help\n";

export function parseMcpArgs(argv: readonly string[]): McpArgsResult {
  if (argv[0] === "status") {
    const extra = argv[1];
    if (extra === "--help" || extra === "-h") {
      if (argv.length > 2) return { ok: false, error: "unknown argument: " + argv[2] };
      return { ok: true, options: { command: "status", help: true } };
    }
    if (extra !== undefined) return { ok: false, error: "unknown argument: " + extra };
    return { ok: true, options: { command: "status", help: false } };
  }
  let transport: McpTransport = "stdio";
  let transportSet = false;
  let port = 3001;
  let portSpecified = false;
  let bridge = false;
  let daemon = false;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      version = true;
      continue;
    }
    if (arg === "--bridge") {
      if (portSpecified) return { ok: false, error: "--bridge does not take --port" };
      if (transportSet || daemon) {
        return { ok: false, error: "--bridge cannot be combined with --transport or --daemon" };
      }
      bridge = true;
      continue;
    }
    if (arg === "--daemon") {
      if (bridge) return { ok: false, error: "--bridge cannot be combined with --transport or --daemon" };
      daemon = true;
      continue;
    }
    if (arg === "--transport") {
      if (bridge) return { ok: false, error: "--bridge cannot be combined with --transport or --daemon" };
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
      if (bridge) return { ok: false, error: "--bridge does not take --port" };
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

  if (daemon && transportSet && transport !== "http") {
    return { ok: false, error: "--daemon implies --transport http; --transport stdio conflicts with it" };
  }
  if (daemon) transport = "http";
  if (help) {
    return { ok: true, options: { command: "serve", transport, port, portSpecified, daemon, bridge, help: true, version } };
  }

  return { ok: true, options: { command: "serve", transport, port, portSpecified, daemon, bridge, help: false, version } };
}
