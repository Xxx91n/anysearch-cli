import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { probeLocalHealth } from "../src/local-service.js";

test("probeLocalHealth refuses non-loopback URLs without sending the token", async () => {
  const started = Date.now();
  const result = await probeLocalHealth("http://user:secret@example.com:33333", "token", 5000);
  assert.equal(result.kind, "network");
  assert.match(result.kind === "network" ? result.message : "", /loopback/);
  assert.ok(Date.now() - started < 1000, "must fail before any network wait");
});

test("probeLocalHealth classifies 401, 403, non-2xx, healthy and malformed bodies", async () => {
  let reply = { status: 200, body: JSON.stringify({ status: "ok" }) };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  const url = "http://127.0.0.1:" + port;
  try {
    let result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.kind === "ok" ? result.body : null, { status: "ok" });

    reply = { status: 401, body: "{}" };
    result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "unauthorized");
    assert.equal(result.kind === "unauthorized" ? result.status : 0, 401);

    reply = { status: 403, body: "{}" };
    result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "http");
    assert.equal(result.kind === "http" ? result.status : 0, 403);

    reply = { status: 500, body: "{}" };
    result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "http");
    assert.equal(result.kind === "http" ? result.status : 0, 500);

    reply = { status: 200, body: "{not json" };
    result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "invalid");

    reply = { status: 200, body: JSON.stringify({ status: "starting" }) };
    result = await probeLocalHealth(url, "token", 1000);
    assert.equal(result.kind, "not_ok");
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test("probeLocalHealth reports a timeout while reading the body as network, not invalid JSON", async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"status":');
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  try {
    const started = Date.now();
    const result = await probeLocalHealth("http://127.0.0.1:" + port, "token", 150);
    assert.equal(result.kind, "network");
    assert.ok(Date.now() - started < 2000);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});
