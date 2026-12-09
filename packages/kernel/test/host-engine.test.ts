// #975 acceptance — the one host-startup assembly the CLI and MCP share.
//
// What this pins:
//   - durable: the DB dir is created owner-only before SQLite opens the file;
//   - memory: nothing is written to disk, even with ANS_DB_PATH set;
//   - the caller's credential parse is used, so the engine never rereads the
//     file behind it (#301);
//   - both DB modes register their native handles with the exit path (#976
//     drains them);
//   - "whatever domain is in effect" is always `active.name`, so an undeclared
//     run loads `default.toml` instead of fanning out with no domain (#975).
//
// Run: pnpm --filter @anysearch-cli/kernel test

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingTeardowns, runTeardown } from "@anysearch-cli/store";
import { createEngineForActiveDomain, createHostEngine } from "../src/host-engine";
import { makeHostEnv, type HostEnv } from "../src/host-env";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "ans-host-engine-"));
}

function hostIn(root: string, env: NodeJS.ProcessEnv = {}): HostEnv {
  return makeHostEnv({ env: { HOME: root, USERPROFILE: root, ...env }, cwd: root, home: root });
}

function writeDomain(dir: string, name: string, enabled: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name + ".toml"), [
    'name = "' + name + '"',
    "[sources]",
    "enabled = [" + enabled.map((id) => JSON.stringify(id)).join(", ") + "]",
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n"), "utf8");
}

test("durable: creates the DB directory owner-only before SQLite opens the file", () => {
  const root = tempRoot();
  const dbPath = join(root, "nested", "anysearch.db");
  try {
    const engine = createHostEngine({
      host: hostIn(root, { ANS_DB_PATH: dbPath }),
      db: "durable",
    });
    assert.ok(existsSync(join(root, "nested")), "the DB directory exists");
    assert.ok(existsSync(dbPath), "the durable DB file exists");
    if (process.platform !== "win32") {
      assert.equal(
        statSync(join(root, "nested")).mode & 0o777,
        0o700,
        "the directory is owner-only (CWE-732)",
      );
    }
  } finally {
    runTeardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("memory: opens nothing on disk even when ANS_DB_PATH points at a file", () => {
  const root = tempRoot();
  const dbPath = join(root, "not-created", "anysearch.db");
  try {
    createHostEngine({
      host: hostIn(root, { ANS_DB_PATH: dbPath }),
      db: "memory",
    });
    assert.equal(existsSync(dbPath), false, "no DB file");
    assert.equal(existsSync(join(root, "not-created")), false, "no DB directory");
  } finally {
    runTeardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("credentialsFile: the caller's parse is used and the file is not read again", () => {
  const root = tempRoot();
  // A broken file on disk: if the engine reread it, the fault would be printed
  // and the snapshot's key would be replaced by "environment only".
  mkdirSync(join(root, ".ans"), { recursive: true });
  writeFileSync(join(root, ".ans", "credentials.json"), "not json", "utf8");
  const realWrite = process.stderr.write.bind(process.stderr);
  let err = "";
  (process.stderr as any).write = (chunk: any) => {
    err += String(chunk);
    return true;
  };
  try {
    const engine = createHostEngine({
      host: hostIn(root),
      db: "memory",
      credentialsFile: {
        bindings: [{ provider: "exa", endpoint: null, apiKey: "only-in-the-caller-parse" }],
      },
    });
    const sources = engine.credentialSources;
    assert.equal(sources?.status, "resolved");
    assert.equal(
      sources?.status === "resolved" ? sources.exa : undefined,
      "user",
      "the snapshot's key reached the arm",
    );
    assert.equal(
      err.includes("not valid JSON"),
      false,
      "the snapshot path never rereads the broken file:\n" + err,
    );
  } finally {
    (process.stderr as any).write = realWrite;
    runTeardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("both DB modes register their native handles for the exit path", () => {
  for (const db of ["durable", "memory"] as const) {
    const root = tempRoot();
    try {
      const before = pendingTeardowns();
      const engine = createHostEngine({
        host: hostIn(root, { ANS_DB_PATH: join(root, "anysearch.db") }),
        db,
      });
      assert.ok(pendingTeardowns() > before, db + ": the engine registered a teardown");
      runTeardown();
      assert.equal(pendingTeardowns(), 0, db + ": the registry drained");
      // The drain closed the handles; a second close is a no-op, not a native
      // double-close.
      assert.doesNotThrow(() => {
        (engine.store as { close?: () => void }).close?.();
        engine.observation.close();
      }, db + ": the handles were already closed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("undeclared domain: the active name is `default` and its TOML is loaded", () => {
  const root = tempRoot();
  const domainsDir = join(root, "domains");
  const dbPath = join(root, "anysearch.db");
  writeDomain(domainsDir, "default", ["anysearch"]);
  try {
    const engine = createEngineForActiveDomain({
      host: hostIn(root, { ANS_DB_PATH: dbPath, ANS_DOMAINS_DIR: domainsDir }),
    });
    assert.equal(engine.domainName, "default", "the convention default, not undefined");
    assert.equal(engine.domainDeclared, false, "nobody declared it");
    assert.deepEqual(
      engine.config?.sources.enabled,
      ["anysearch"],
      "default.toml decides the provider set even when nobody declared a domain",
    );
    assert.ok(existsSync(dbPath), "createEngineForActiveDomain defaults to the durable DB");
  } finally {
    runTeardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("declared domain: the name and declaration travel from active.* unchanged", () => {
  const root = tempRoot();
  const domainsDir = join(root, "domains");
  writeDomain(domainsDir, "docs", ["exa"]);
  try {
    const engine = createEngineForActiveDomain({
      host: hostIn(root, {
        ANS_DB_PATH: join(root, "anysearch.db"),
        ANS_DOMAINS_DIR: domainsDir,
        ANS_DOMAIN: "docs",
      }),
    });
    assert.equal(engine.domainName, "docs");
    assert.equal(engine.domainDeclared, true);
    assert.deepEqual(engine.config?.sources.enabled, ["exa"]);
  } finally {
    runTeardown();
    rmSync(root, { recursive: true, force: true });
  }
});
