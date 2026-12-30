// Strict argument contract for the MCP entry (`ans-mcp` / `ans mcp`).
import assert from "node:assert/strict";
import test from "node:test";
import { parseMcpArgs } from "../src/cli-args.js";

function ok(argv: string[]) {
  const result = parseMcpArgs(argv);
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  if (!result.ok) throw new Error(result.error);
  return result.options;
}

function fails(argv: string[], pattern: RegExp) {
  const result = parseMcpArgs(argv);
  assert.equal(result.ok, false, "expected usage error for " + JSON.stringify(argv));
  if (result.ok) return;
  assert.match(result.error, pattern);
}

test("defaults to stdio on port 3001", () => {
  assert.deepEqual(ok([]), {
    command: "serve",
    transport: "stdio",
    port: 3001,
    portSpecified: false,
    daemon: false,
    bridge: false,
    help: false,
    version: false,
  });
});

test("accepts both transports and valid port boundaries", () => {
  assert.equal(ok(["--transport", "http"]).transport, "http");
  assert.equal(ok(["--transport", "stdio"]).transport, "stdio");
  assert.equal(ok(["--port", "1"]).port, 1);
  assert.equal(ok(["--port", "1"]).portSpecified, true);
  assert.equal(ok(["--port", "65535"]).port, 65535);
  assert.equal(ok(["--port", "3001", "--port", "4000"]).port, 4000);
});

test("--daemon implies http and keeps an explicit port marker", () => {
  assert.deepEqual(ok(["--daemon"]), {
    command: "serve",
    transport: "http",
    port: 3001,
    portSpecified: false,
    daemon: true,
    bridge: false,
    help: false,
    version: false,
  });
  const explicit = ok(["--daemon", "--transport", "http", "--port", "4000"]);
  assert.equal(explicit.transport, "http");
  assert.equal(explicit.daemon, true);
  assert.equal(explicit.port, 4000);
  assert.equal(explicit.portSpecified, true);
  assert.equal(ok(["--daemon", "--help"]).help, true);
});

test("recognises help flags and still validates other arguments", () => {
  assert.equal(ok(["--help"]).help, true);
  assert.equal(ok(["-h"]).help, true);
  assert.equal(ok(["--transport", "http", "--help"]).help, true);
  assert.equal(ok(["--bridge", "--help"]).help, true);
  assert.equal(ok(["--daemon", "--transport", "http", "--help"]).help, true);
  fails(["--help", "--bogus"], /unknown argument: --bogus/);
  fails(["--help", "--port", "99999"], /--port must be an integer between 1 and 65535/);
  fails(["--bridge", "--transport", "stdio", "--help"], /--bridge cannot be combined/);
});

test("recognises version flags and still validates other arguments", () => {
  assert.equal(ok(["--version"]).version, true);
  assert.equal(ok(["-v"]).version, true);
  assert.equal(ok(["--transport", "http", "--version"]).version, true);
  assert.equal(ok(["--bridge", "--version"]).version, true);
  const both = ok(["--help", "--version"]);
  assert.equal(both.help, true);
  assert.equal(both.version, true);
  fails(["--version", "--bogus"], /unknown argument: --bogus/);
  fails(["--version", "--port", "99999"], /--port must be an integer between 1 and 65535/);
  fails(["status", "--version"], /unknown argument: --version/);
});

test("rejects invalid transport values", () => {
  fails(["--transport"], /--transport requires a value/);
  fails(["--transport", "grpc"], /invalid --transport value: grpc/);
  fails(["--transport", "HTTP"], /invalid --transport value: HTTP/);
  fails(["--transport", "--help"], /invalid --transport value: --help/);
});

test("rejects invalid ports instead of falling back to 3001", () => {
  const invalid = /--port must be an integer between 1 and 65535/;
  fails(["--port"], invalid);
  fails(["--port", "abc"], invalid);
  fails(["--port", "0"], invalid);
  fails(["--port", "-1"], invalid);
  fails(["--port", "65536"], invalid);
  fails(["--port", "99999999999999999999"], invalid);
  fails(["--port", "1.5"], invalid);
  fails(["--port", "+3001"], invalid);
  fails(["--port", "3e3"], invalid);
  fails(["--port", " 3001"], invalid);
  fails(["--port", "--help"], invalid);
});

test("rejects unknown flags and subcommands", () => {
  fails(["--bogus"], /unknown argument: --bogus/);
  fails(["--transport=http"], /unknown argument: --transport=http/);
  fails(["stop"], /unknown argument: stop/);
  fails(["stop", "--help"], /unknown argument: stop/);
});

test("accepts the read-only status subcommand alone and rejects serve flags after it", () => {
  assert.deepEqual(ok(["status"]), { command: "status", help: false });
  assert.deepEqual(ok(["status", "--help"]), { command: "status", help: true });
  assert.deepEqual(ok(["status", "-h"]), { command: "status", help: true });
  fails(["status", "--port", "3001"], /unknown argument: --port/);
  fails(["status", "--daemon"], /unknown argument: --daemon/);
  fails(["status", "--help", "--bogus"], /unknown argument: --bogus/);
  fails(["--daemon", "status"], /unknown argument: status/);
});

test("accepts --bridge as the thin stdio bridge mode", () => {
  const options = ok(["--bridge"]);
  assert.equal(options.bridge, true);
  assert.equal(options.transport, "stdio");
  assert.equal(options.daemon, false);
  assert.equal(ok(["--bridge", "--help"]).bridge, true);
});

test("rejects conflicting mode combinations", () => {
  fails(["--bridge", "--port", "3001"], /--bridge does not take --port/);
  fails(["--bridge", "--port", "abc"], /--bridge does not take --port/);
  fails(["--port", "3001", "--bridge"], /--bridge does not take --port/);
  fails(["--port", "abc", "--bridge"], /--port must be an integer between 1 and 65535/);
  fails(["--bridge", "--transport", "http"], /--bridge cannot be combined/);
  fails(["--transport", "http", "--bridge"], /--bridge cannot be combined/);
  fails(["--transport", "--bridge"], /invalid --transport value: --bridge/);
  fails(["--transport", "stdio", "--bridge"], /--bridge cannot be combined/);
  fails(["--bridge", "--daemon"], /--bridge cannot be combined/);
  fails(["--daemon", "--bridge"], /--bridge cannot be combined/);
  fails(["--daemon", "--transport", "stdio"], /--daemon implies --transport http/);
});
