// #729 — preference write entries share the secret guard. A secret-shaped key or
// value must never reach t0_preferences or MEMORY.md, whether it comes from
// `pref remember` or from resolving a legacy quarantined row with `--promote`.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Database from "better-sqlite3";
import { SqliteSessionStore } from "@anysearch-cli/store";

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, "..", "dist", "index.js");
// Matches the shared containsSecret pattern: sk- + alnum + 14 more.
const SECRET = "sk-abcdefghijklmnop";

function run(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  // ES2022 libs: no Promise.withResolvers in this package.
  return new Promise((settle, reject) => {
    const p = spawn(process.execPath, [DIST, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    // Failure guard, not a wait: a hung child must fail instead of stalling CI.
    const timer = setTimeout(() => { p.kill(); reject(new Error("timeout " + args.join(" "))); }, 15000);
    p.on("close", (code) => {
      clearTimeout(timer);
      settle({ code: code ?? 1, stdout, stderr });
    });
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function sandbox(): { home: string; dbPath: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "ans-pref-secret-"));
  const dbPath = join(home, "test.db");
  const env = { ...process.env, USERPROFILE: home, HOME: home, ANS_DB_PATH: dbPath, ANS_DOMAIN: "" };
  return { home, dbPath, env };
}

function memoryText(home: string): string {
  const path = join(home, ".ans", "MEMORY.md");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function t0Rows(dbPath: string, key: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    // better-sqlite3 types .get() as unknown; COUNT(*) always returns one row.
    const row = db.prepare("SELECT COUNT(*) AS n FROM t0_preferences WHERE key = ?").get(key) as { n: number } | undefined;
    return row?.n ?? 0;
  } finally {
    db.close();
  }
}

function quarantineState(dbPath: string, id: number): string | null {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT quarantine FROM retrieval_results WHERE id = ?").get(id) as { quarantine: string | null } | undefined;
    return row?.quarantine ?? null;
  } finally {
    db.close();
  }
}

test("pref remember rejects a secret value before it reaches the table or MEMORY.md", async () => {
  const { home, dbPath, env } = sandbox();
  try {
    const rejected = await run(["pref", "remember", "api.token", SECRET], env, home);
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.match(rejected.stderr, /secret/);
    assert.equal(t0Rows(dbPath, "api.token"), 0, "rejected value must not get a t0 row");
    assert.ok(!memoryText(home).includes(SECRET), "MEMORY.md must not carry the rejected value");

    const accepted = await run(["pref", "remember", "tone", "concise"], env, home);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.ok(memoryText(home).includes("concise"), "an ordinary preference still promotes and projects");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pref review --promote keeps an ordinary quarantined row and projects it", async () => {
  const { home, dbPath, env } = sandbox();
  try {
    const store = new SqliteSessionStore(dbPath);
    const session = await store.createSession("code");
    store.close();

    const db = new Database(dbPath);
    const inserted = db
      .prepare(
        "INSERT INTO retrieval_results (session_id, url, title, snippet, source, entity, evidence, quarantine) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(session.id, "https://example.com/legacy-ok", "legacy preference", "concise answers", "exa", "legacy/preference", 0.4, "equal_conflict");
    const id = Number(inserted.lastInsertRowid);
    db.close();

    const promoted = await run(["pref", "review", "--promote", String(id)], env, home);
    assert.equal(promoted.code, 0, promoted.stderr);
    assert.match(promoted.stdout, new RegExp("#" + id + " resolved"), "success names the resolved row");
    assert.equal(t0Rows(dbPath, "legacy/preference"), 1, "an ordinary value gets a t0 row");
    assert.equal(quarantineState(dbPath, id), null, "a successful promote clears the quarantine flag");
    assert.ok(memoryText(home).includes("concise answers"), "the promoted value reaches MEMORY.md");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pref review --promote rejects a secret from a legacy quarantined row", async () => {
  const { home, dbPath, env } = sandbox();
  try {
    // Seed a row written before the session guard existed: adjudicateMemory now
    // rejects secrets at write time, so the only way this shape can exist is
    // an older database.
    const store = new SqliteSessionStore(dbPath);
    const session = await store.createSession("code");
    store.close();

    const db = new Database(dbPath);
    const inserted = db
      .prepare(
        "INSERT INTO retrieval_results (session_id, url, title, snippet, source, entity, evidence, quarantine) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(session.id, "https://example.com/legacy", "legacy token", SECRET, "exa", "legacy/token", 0.2, "equal_conflict");
    const id = Number(inserted.lastInsertRowid);
    db.close();

    const rejected = await run(["pref", "review", "--promote", String(id)], env, home);
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.match(rejected.stderr, /secret/);
    assert.equal(t0Rows(dbPath, "legacy/token"), 0, "rejected value must not get a t0 row");
    assert.equal(quarantineState(dbPath, id), "equal_conflict", "a rejected promote must leave the quarantined row untouched");
    assert.ok(!memoryText(home).includes(SECRET), "MEMORY.md must not carry the rejected value");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
