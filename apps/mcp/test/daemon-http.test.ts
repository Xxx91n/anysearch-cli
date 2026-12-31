// #1122: shared daemon HTTP boundary — loopback Host/Origin (403 before 401),
// loopback-only CORS, bearer auth, 1 MiB JSON cap, JSON error pages, redacted
// 500, and the daemon /health contract. Standalone stays unchanged.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Express } from "express";
import { createHttpApp } from "../src/http.js";
import { startDaemon } from "../src/daemon.js";
import { redactDiagnostic } from "../src/stderr.js";
import { createMcpToolState } from "../src/tool-state.js";
import { createMockEngine } from "./helpers/mock-engine.js";

const TOKEN = "sec-test-token";

function listen(app: Express): Promise<{ server: Server; port: number }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ server: Server; port: number }>();
  const server = createServer(app);
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address() as AddressInfo;
    resolve({ server, port: address.port });
  });
  return promise;
}

async function close(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  server.closeAllConnections?.();
  await promise;
}

function rawRequest(port: number, lines: string[]): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = net.connect(port, "127.0.0.1");
  let buffer = "";
  socket.setTimeout(5000, () => { socket.destroy(); resolve(buffer); });
  socket.on("connect", () => socket.write(lines.join("\r\n") + "\r\n\r\n"));
  socket.on("data", (chunk) => { buffer += chunk.toString("utf8"); });
  socket.on("end", () => resolve(buffer));
  socket.on("error", () => resolve(buffer));
  return promise;
}

function statusOf(raw: string): number {
  const match = raw.match(/^HTTP\/1\.\d (\d{3})/);
  return match ? Number(match[1]) : 0;
}

function daemonHealth() {
  return {
    status: "ok" as const,
    server: "anysearch-mcp" as const,
    version: "0.0.0",
    buildId: null,
    commit: null,
    builtAt: null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    instanceId: randomUUID(),
    domain: "default",
  };
}

function post(port: number, body: string, headers: Record<string, string> = {}) {
  return fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });
}

test("daemon auth: /health and /mcp require the same bearer, wrong tokens are 401", { timeout: 30000 }, async () => {
  const health = daemonHealth();
  const errors: unknown[] = [];
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    daemon: {
      token: TOKEN,
      health: () => health,
      onError: (error) => errors.push(error),
    },
  });
  const { server, port } = await listen(app);
  try {
    const missing = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(missing.status, 401);
    assert.deepEqual(await missing.json(), { error: { code: -32001, message: "Unauthorized" } });
    const missingMcp = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(missingMcp.status, 401);

    for (const wrong of ["sec-test-tokeX", "sec-test-toke", "wrong"]) {
      const response = await fetch("http://127.0.0.1:" + port + "/health", {
        headers: { Authorization: "Bearer " + wrong },
      });
      assert.equal(response.status, 401, wrong);
    }

    const validHealth = await fetch("http://127.0.0.1:" + port + "/health", {
      headers: { Authorization: "Bearer " + TOKEN },
    });
    assert.equal(validHealth.status, 200);
    assert.deepEqual(await validHealth.json(), health);
    assert.equal(errors.length, 0);

    const validMcp = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {
      Authorization: "Bearer " + TOKEN,
    });
    assert.equal(validMcp.status, 200, "the same bearer opens /mcp");

    const notFound = await fetch("http://127.0.0.1:" + port + "/not-a-route", {
      headers: { Authorization: "Bearer " + TOKEN },
    });
    assert.equal(notFound.status, 404);
    assert.match(notFound.headers.get("content-type") ?? "", /application\/json/);
    assert.doesNotMatch(await notFound.text(), /<html|Cannot GET/i, "unknown routes answer JSON, not Express HTML");
  } finally {
    await close(server);
  }
});

test("daemon Host/Origin: 403 before 401, loopback CORS reflection, OPTIONS before auth", { timeout: 30000 }, async () => {
  const health = daemonHealth();
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    daemon: {
      token: TOKEN,
      health: () => health,
    },
  });
  const { server, port } = await listen(app);
  try {
    const badHost = await rawRequest(port, [
      "GET /health HTTP/1.1",
      "Host: evil.example",
      "Connection: close",
    ]);
    assert.equal(statusOf(badHost), 403, "non-loopback Host without token is 403, not 401");

    const badOrigin = await fetch("http://127.0.0.1:" + port + "/health", {
      headers: { Origin: "http://evil.example" },
    });
    assert.equal(badOrigin.status, 403, "non-loopback Origin without token is 403, not 401");

    const badHostWithToken = await rawRequest(port, [
      "GET /health HTTP/1.1",
      "Host: evil.example",
      "Authorization: Bearer " + TOKEN,
      "Connection: close",
    ]);
    assert.equal(statusOf(badHostWithToken), 403, "a valid token does not excuse a bad Host");

    const bareV6 = await rawRequest(port, [
      "GET /health HTTP/1.1",
      "Host: ::1",
      "Authorization: Bearer " + TOKEN,
      "Connection: close",
    ]);
    assert.equal(statusOf(bareV6), 200, "bare ::1 Host is loopback");

    const bracketedV6 = await rawRequest(port, [
      "GET /health HTTP/1.1",
      "Host: [::1]:" + port,
      "Authorization: Bearer " + TOKEN,
      "Connection: close",
    ]);
    assert.equal(statusOf(bracketedV6), 200, "bracketed [::1]:port Host is loopback");

    const noOrigin = await fetch("http://127.0.0.1:" + port + "/health", {
      headers: { Authorization: "Bearer " + TOKEN },
    });
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.headers.get("access-control-allow-origin"), null, "never '*' or a header without Origin");

    const origin = "http://localhost:5173";
    const reflected = await fetch("http://127.0.0.1:" + port + "/health", {
      headers: { Origin: origin, Authorization: "Bearer " + TOKEN },
    });
    assert.equal(reflected.status, 200);
    assert.equal(reflected.headers.get("access-control-allow-origin"), origin);
    assert.match(reflected.headers.get("vary") ?? "", /Origin/i);
    assert.equal(
      reflected.headers.get("access-control-allow-headers"),
      "Authorization, Content-Type, x-ans-project, MCP-Protocol-Version",
    );
    assert.equal(reflected.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");

    const preflight = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "OPTIONS",
      headers: { Origin: origin },
    });
    assert.equal(preflight.status, 204, "OPTIONS answers before auth");
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(
      preflight.headers.get("access-control-allow-headers"),
      "Authorization, Content-Type, x-ans-project, MCP-Protocol-Version",
    );

    const badPreflight = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "OPTIONS",
      headers: { Origin: "http://evil.example" },
    });
    assert.equal(badPreflight.status, 403);
  } finally {
    await close(server);
  }
});

test("daemon body cap: auth before parsing, JSON 413 and 400 instead of Express HTML", { timeout: 30000 }, async () => {
  const health = daemonHealth();
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    daemon: {
      token: TOKEN,
      health: () => health,
    },
  });
  const { server, port } = await listen(app);
  try {
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", pad: "x".repeat(1024 * 1024 + 128) });
    const unauth = await post(port, huge);
    assert.equal(unauth.status, 401, "an unauthenticated caller is refused before its body is buffered");

    const tooLarge = await post(port, huge, { Authorization: "Bearer " + TOKEN });
    assert.equal(tooLarge.status, 413);
    assert.match(tooLarge.headers.get("content-type") ?? "", /application\/json/);
    const tooLargeBody: unknown = await tooLarge.json();
    assert.equal(typeof tooLargeBody, "object");
    assert.doesNotMatch(JSON.stringify(tooLargeBody), /<html|<pre|PayloadTooLargeError/i);

    const otherType = await post(port, huge, {
      Authorization: "Bearer " + TOKEN,
      "content-type": "application/octet-stream",
    });
    assert.equal(otherType.status, 400, "non-JSON content types are rejected before body parsing");
    assert.match(otherType.headers.get("content-type") ?? "", /application\/json/);

    const upperPath = await fetch("http://127.0.0.1:" + port + "/MCP", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "content-type": "text/plain" },
      body: "not json",
    });
    assert.equal(upperPath.status, 400, "case-insensitive Express route cannot bypass the non-JSON guard");
    assert.match(upperPath.headers.get("content-type") ?? "", /application\/json/);

    const malformed = await post(port, "{ broken", { Authorization: "Bearer " + TOKEN });
    assert.equal(malformed.status, 400);
    assert.match(malformed.headers.get("content-type") ?? "", /application\/json/);
    const malformedBody: unknown = await malformed.json();
    assert.equal(typeof malformedBody, "object");
    assert.doesNotMatch(JSON.stringify(malformedBody), /SyntaxError|<html|<pre/i);

    const unsupportedCharset = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=latin1",
        Authorization: "Bearer " + TOKEN,
      },
      body: "{}",
    });
    assert.equal(unsupportedCharset.status, 400, "non-JSON parser errors stay a generic 400");
    assert.match(unsupportedCharset.headers.get("content-type") ?? "", /application\/json/);
    assert.doesNotMatch(JSON.stringify(await unsupportedCharset.json()), /Invalid JSON|<html|charset|latin1/i);
  } finally {
    await close(server);
  }
});

test("daemon 500: generic body on the wire, redacted detail for stderr", { timeout: 30000 }, async () => {
  const health = daemonHealth();
  const errors: unknown[] = [];
  const engine = createMockEngine();
  Object.defineProperty(engine, "store", {
    configurable: true,
    get() {
      throw new Error("boom at /home/alice/.ans/credentials.json with sk-proj-SECRET123456");
    },
  });
  const app = createHttpApp(engine as never, createMcpToolState(), {
    daemon: {
      token: TOKEN,
      health: () => health,
      onError: (error) => errors.push(error),
    },
  });
  const { server, port } = await listen(app);
  try {
    const response = await post(
      port,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }),
      { Authorization: "Bearer " + TOKEN },
    );
    assert.equal(response.status, 500);
    const body = JSON.stringify(await response.json());
    assert.match(body, /Internal error/);
    assert.doesNotMatch(body, /boom|\/home\/alice|SECRET123456|credentials\.json/);
    assert.equal(errors.length, 1);
    const logged = redactDiagnostic(errors[0]);
    assert.doesNotMatch(logged, /\/home\/alice|SECRET123456/);
    assert.match(logged, /\[path\]|\[redacted\]/);
  } finally {
    await close(server);
  }
});

test("startDaemon owns its server handle: post-listen errors reach fatal and close clears discovery/lock", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-daemon-handle-"));
  try {
    const env = { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv;
    const fatal: unknown[] = [];
    const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
      port: 0,
      portSpecified: true,
      env,
      warn: () => {},
      fatal: (error) => fatal.push(error),
    });
    const discoveryPath = join(home, ".ans", "mcp", "default.json");
    const lockPath = discoveryPath + ".lock";
    try {
      assert.equal(handle.server.listening, true);
      assert.equal(existsSync(discoveryPath), true);
      assert.equal(existsSync(lockPath), true);
      handle.server.emit("error", new Error("post-listen boom"));
      assert.equal(fatal.length, 1, "the persistent server.on('error') handler forwards to fatal");
      assert.equal(fatal[0] instanceof Error ? fatal[0].message : String(fatal[0]), "post-listen boom");
    } finally {
      await handle.close();
    }
    assert.equal(handle.server.listening, false, "close() closes the saved http.Server handle");
    assert.equal(existsSync(discoveryPath), false, "close() clears our own discovery record");
    assert.equal(existsSync(lockPath), false, "close() releases our own singleton lock");
    let afterCloseErrors = 0;
    handle.server.on("error", () => { afterCloseErrors += 1; });
    handle.server.emit("error", new Error("after close boom"));
    assert.equal(afterCloseErrors, 1);
    assert.equal(fatal.length, 1, "close() removes the persistent server error handler");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("daemon activity counts only authorized POST /mcp until the handler releases", { timeout: 30000 }, async () => {
  const health = daemonHealth();
  let begins = 0;
  let ends = 0;
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    daemon: {
      token: TOKEN,
      health: () => health,
    },
    activity: {
      begin: () => {
        begins += 1;
        let done = false;
        return () => { if (!done) { done = true; ends += 1; } };
      },
    },
  });
  const { server, port } = await listen(app);
  const waitFor = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  try {
    const unauth = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(unauth.status, 401);
    await unauth.body?.cancel();
    assert.equal(begins, 0, "a rejected 401 request is not idle activity");

    const healthRes = await fetch("http://127.0.0.1:" + port + "/health", {
      headers: { Authorization: "Bearer " + TOKEN },
    });
    assert.equal(healthRes.status, 200);
    await healthRes.body?.cancel();
    assert.equal(begins, 0, "/health is not idle activity");

    const ok = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {
      Authorization: "Bearer " + TOKEN,
    });
    assert.equal(ok.status, 200);
    await ok.json();
    assert.equal(begins, 1, "an authorized POST /mcp counts before body parsing");
    await waitFor(() => ends === 1);
    assert.equal(ends, 1, "released after the handler's finally awaited server.close()");

    // Express routes are case-insensitive and non-strict: /MCP/ reaches the
    // same handler, so the activity counter must cover it too.
    const upper = await fetch("http://127.0.0.1:" + port + "/MCP/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer " + TOKEN,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(upper.status, 200);
    await upper.json();
    assert.equal(begins, 2, "the route-equivalent /MCP/ counts as activity");
    await waitFor(() => ends === 2);
    assert.equal(ends, 2);

    const bad = await post(port, "{not json", { Authorization: "Bearer " + TOKEN });
    assert.equal(bad.status, 400);
    await bad.body?.cancel();
    assert.equal(begins, 3);
    await waitFor(() => ends === 3);
    assert.equal(ends, 3, "a body-parser rejection releases on finish");
  } finally {
    await close(server);
  }
});

test("standalone /health keeps the three-field shape and anonymous access by default", { timeout: 30000 }, async () => {
  const previous = process.env.ANS_MCP_KEY;
  delete process.env.ANS_MCP_KEY;
  const app = createHttpApp(createMockEngine() as never);
  const { server, port } = await listen(app);
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      server: "anysearch-mcp",
      version: "0.0.0",
    });
  } finally {
    if (previous !== undefined) process.env.ANS_MCP_KEY = previous;
    await close(server);
  }
});

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

test("standalone activity counts POST /mcp and never /health", { timeout: 30000 }, async () => {
  const previous = process.env.ANS_MCP_KEY;
  delete process.env.ANS_MCP_KEY;
  let begins = 0;
  let ends = 0;
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    activity: {
      begin: () => {
        begins += 1;
        let done = false;
        return () => { if (!done) { done = true; ends += 1; } };
      },
    },
  });
  const { server, port } = await listen(app);
  try {
    const healthRes = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(healthRes.status, 200);
    await healthRes.body?.cancel();
    assert.equal(begins, 0, "/health is not idle activity");

    const ok = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(ok.status, 200);
    await ok.json();
    assert.equal(begins, 1);
    await waitFor(() => ends === 1);
    assert.equal(ends, 1);

    const bad = await post(port, "{not json");
    assert.equal(bad.status, 400);
    await bad.body?.cancel();
    assert.equal(begins, 2);
    await waitFor(() => ends === 2);
    assert.equal(ends, 2, "a body-parser rejection releases on finish");
  } finally {
    if (previous === undefined) delete process.env.ANS_MCP_KEY;
    else process.env.ANS_MCP_KEY = previous;
    await close(server);
  }
});

test("standalone ANS_MCP_KEY rejects before body parsing and activity", { timeout: 30000 }, async () => {
  let begins = 0;
  const app = createHttpApp(createMockEngine() as never, createMcpToolState(), {
    env: { ANS_MCP_KEY: "standalone-key" },
    activity: {
      begin: () => { begins += 1; return () => {}; },
    },
  });
  const { server, port } = await listen(app);
  try {
    const unauth = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(unauth.status, 401);
    await unauth.body?.cancel();
    assert.equal(begins, 0, "a rejected standalone request is not idle activity");

    const auth = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {
      Authorization: "Bearer standalone-key",
    });
    assert.equal(auth.status, 200);
    await auth.json();
    assert.equal(begins, 1);
  } finally {
    await close(server);
  }
});
