import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "collect-mcp-processes.ps1");
const MOCK = path.join(HERE, "collect-mcp-processes-mock.ps1");
const skip = process.platform !== "win32" ? "Windows-only PowerShell measurement script" : false;

function runMock(scenario, extra = "") {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", MOCK, "-Scenario", scenario];
  if (extra) args.push("-Extra", extra);
  const res = spawnSync("powershell.exe", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(res.status, 0, `mock ${scenario} failed: ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout);
}

function runScript(args) {
  return spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("phase 0 cmd wrappers count pairs and per-jam memory", { skip }, () => {
  const j = runMock("phase0-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.ansMcpPaired, 2);
  assert.equal(j.anysearch.processCount, 6);
  assert.equal(j.anysearch.perJam.privateMB, 117.5);
});

test("phase 1 same-process entry counts mcpEntry and no paired legacy child", { skip }, () => {
  const j = runMock("phase1-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.mcpEntry, 2);
  assert.equal(j.counts.ansMcpPaired, 0);
  assert.equal(j.anysearch.processCount, 4);
  assert.equal(j.anysearch.perJam.privateMB, 69.5);
  assert.deepEqual(j.entries.map((e) => e.kind), ["mcpEntry", "mcpEntry"]);
});

test("phase 2b bridge and daemon counts", { skip }, () => {
  const j = runMock("phase2b-cmd");
  assert.equal(j.n, 2);
  assert.equal(j.counts.cmdWrappers, 2);
  assert.equal(j.counts.mcpBridge, 2);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 5);
  assert.equal(j.anysearch.perJam.privateMB, 67.5);
});

test("daemon cmd wrapper is counted in anysearch but not in n", { skip }, () => {
  const j = runMock("daemon-cmd");
  assert.equal(j.n, 0);
  assert.equal(j.counts.daemonCmdWrappers, 1);
  assert.equal(j.counts.mcpDaemon, 1);
  assert.equal(j.anysearch.processCount, 2);
});

test("bridge http cmd wrapper stays in cmdWrappers", { skip }, () => {
  const j = runMock("bridge-http-cmd");
  assert.equal(j.n, 1);
  assert.equal(j.counts.cmdWrappers, 1);
  assert.equal(j.counts.mcpBridge, 1);
  assert.equal(j.anysearch.processCount, 2);
});

test("1mcp substring in paths does not steal anysearch processes", { skip }, () => {
  const j = runMock("oneMcp-false-positive");
  assert.equal(j.counts.oneMcp, 0);
  assert.equal(j.counts.mcpEntry, 4);
  assert.equal(j.n, 4);
  assert.equal(j.anysearch.processCount, 5);
});

test("excluded processes stay out of anysearch", { skip }, () => {
  const j = runMock("excluded");
  assert.equal(j.counts.oneMcp, 1);
  assert.equal(j.counts.contextMode, 1);
  assert.equal(j.counts.pluginServer, 1);
  assert.equal(j.counts.hooks, 1);
  assert.equal(j.anysearch.processCount, 2);
});

test("ports only include listening local addresses", { skip }, () => {
  const j = runMock("ports");
  assert.equal(j.ports.length, 3);
  assert.ok(j.ports.every((line) => !line.includes("ESTABLISHED")));
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:3001") && line.includes("LISTENING")));
  assert.ok(j.ports.some((line) => line.includes("127.0.0.1:33333") && line.includes("LISTENING")));
  assert.ok(j.ports.some((line) => line.startsWith("UDP") && line.includes("0.0.0.0:3001")));
});

test("multi-sample output has median/min/max and no n inside aggregates", { skip }, () => {
  const j = runMock("phase1-cmd", "-Samples 2 -IntervalMs 0 -N 10");
  assert.equal(j.sampleCount, 2);
  assert.equal(j.samplesRequested, 2);
  assert.equal(j.median.anysearch.perJam.privateMB, 13.9);
  assert.equal(j.median.anysearch.perJam.processCount, 0.4);
  assert.equal(Object.hasOwn(j.median, "n"), false);
  assert.deepEqual(j.sampleErrors, []);
});

test("help goes to stdout and -Json -Help keeps stdout empty", { skip }, () => {
  const help = runScript(["-Help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const jsonHelp = runScript(["-Json", "-Help"]);
  assert.equal(jsonHelp.status, 0);
  assert.equal(jsonHelp.stdout, "");
  assert.match(jsonHelp.stderr, /Usage:/);
});
