import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTaskRegistry, openTaskRegistryReadonly } from "../src/task-registry.js";

test("openTaskRegistryReadonly reads processes, tasks and gate without writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-registry-ro-"));
  const dbPath = join(dir, "ans.db");
  try {
    const writer = openTaskRegistry(dbPath);
    writer.registerProcess({ entry: "mcp", build: "build-1" });
    writer.registerTask({ kind: "mcp.recall_memory", role: "business", entry: "mcp" });
    const gate = writer.openGate({ note: "readonly test" });
    writer.close();

    const reader = openTaskRegistryReadonly(dbPath);
    try {
      const processes = reader.openProcesses();
      assert.equal(processes.length, 1);
      assert.equal(processes[0]!.entry, "mcp");
      assert.equal(processes[0]!.build, "build-1");
      assert.equal(processes[0]!.ownerState, "alive");
      const tasks = reader.openTasks();
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]!.kind, "mcp.recall_memory");
      const gateState = reader.gateOwnerState();
      assert.equal(gateState?.gate.gateId, gate.gateId);
      assert.equal(gateState?.ownerState, "alive");
    } finally {
      reader.close();
    }
    assert.throws(() => openTaskRegistryReadonly(join(dir, "missing.db")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owner probe treats an empty host and Windows case-only host differences as local", () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-registry-host-"));
  const dbPath = join(dir, "ans.db");
  try {
    const emptyHost = openTaskRegistry(dbPath, { owner: { pid: process.pid, host: "" } });
    emptyHost.registerProcess({ entry: "mcp", build: "empty-host" });
    emptyHost.close();

    const reader = openTaskRegistry(dbPath);
    try {
      const emptyRow = reader.openProcesses().find((row) => row.build === "empty-host");
      assert.equal(emptyRow?.ownerState, "alive");
    } finally {
      reader.close();
    }

    if (process.platform === "win32") {
      const upper = openTaskRegistry(dbPath, { owner: { pid: process.pid, host: hostname().toUpperCase() } });
      upper.registerProcess({ entry: "mcp", build: "upper-host" });
      upper.close();
      const again = openTaskRegistry(dbPath);
      try {
        const row = again.openProcesses().find((entry) => entry.build === "upper-host");
        assert.equal(row?.ownerState, "alive");
      } finally {
        again.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
