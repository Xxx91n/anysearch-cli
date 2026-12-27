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
    transport: "stdio",
    port: 3001,
    bridge: false,
    daemon: false,
    help: false,
  });
});

test("accepts both transports and valid port boundaries", () => {
  assert.equal(ok(["--transport", "http"]).transport, "http");
  assert.equal(ok(["--transport", "stdio"]).transport, "stdio");
  assert.equal(ok(["--port", "1"]).port, 1);
  assert.equal(ok(["--port", "65535"]).port, 65535);
  assert.equal(ok(["--port", "3001", "--port", "4000"]).port, 4000);
});

test("recognises help flags and lets help win over other arguments", () => {
  assert.equal(ok(["--help"]).help, true);
  assert.equal(ok(["-h"]).help, true);
  assert.equal(ok(["--help", "--bogus"]).help, true);
  assert.equal(ok(["--bridge", "--transport", "stdio", "--help"]).help, true);
});

test("rejects invalid transport values", () => {
  fails(["--transport"], /--transport requires a value/);
  fails(["--transport", "grpc"], /invalid --transport value: grpc/);
  fails(["--transport", "HTTP"], /invalid --transport value: HTTP/);
  fails(["--transport", "--help"], /invalid --transport value: --help/);
});

test("rejects invalid ports instead of falling back to 3001", () => {
  fails(["--port"], /--port requires an integer/);
  fails(["--port", "abc"], /--port requires an integer/);
  fails(["--port", "0"], /between 1 and 65535/);
  fails(["--port", "-1"], /--port requires an integer/);
  fails(["--port", "65536"], /between 1 and 65535/);
  fails(["--port", "1.5"], /--port requires an integer/);
  fails(["--port", "+3001"], /--port requires an integer/);
  fails(["--port", "3e3"], /--port requires an integer/);
  fails(["--port", " 3001"], /--port requires an integer/);
  fails(["--port", "--help"], /--port requires an integer/);
});

test("rejects unknown flags and subcommands", () => {
  fails(["--bogus"], /unknown argument: --bogus/);
  fails(["--transport=http"], /unknown argument: --transport=http/);
  fails(["stop"], /unknown argument: stop/);
  fails(["status"], /unknown argument: status/);
});

test("accepts mode flags and rejects conflicting combinations", () => {
  assert.equal(ok(["--bridge"]).bridge, true);
  assert.equal(ok(["--daemon"]).daemon, true);
  assert.equal(ok(["--daemon", "--transport", "http"]).daemon, true);

  fails(["--bridge", "--transport", "http"], /--bridge cannot be combined/);
  fails(["--transport", "stdio", "--bridge"], /--bridge cannot be combined/);
  fails(["--bridge", "--daemon"], /--bridge cannot be combined/);
  fails(["--daemon", "--bridge"], /--bridge cannot be combined/);
  fails(["--daemon", "--transport", "stdio"], /--daemon implies --transport http/);
});
