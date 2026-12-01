// #731: the user-level `[recall].projects` reader. It is the only source of
// the cross-project allowlist; a project's own `.ans/config.toml` never gets
// read. Missing means an empty list, broken fails closed with a named reason,
// and one bad entry is skipped without dropping the rest.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readRecallAllowlist } from "../src/config-recall.js";

function makeHome(): { home: string; configPath: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "ans-recall-allow-"));
  const configPath = join(home, ".ans", "config.toml");
  return { home, configPath, env: { ...process.env, HOME: home, USERPROFILE: home } };
}

function writeConfig(path: string, toml: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, toml, "utf8");
}

test("missing user config is an empty allowlist, not a fault", () => {
  const box = makeHome();
  try {
    const allow = readRecallAllowlist(box.env);
    assert.equal(allow.path, box.configPath);
    assert.deepEqual(allow.projects, []);
    assert.deepEqual(allow.notes, []);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("absolute entries are returned as written; comparison canonicalizes downstream", () => {
  const box = makeHome();
  const base = join(box.home, "p1");
  try {
    const withParent = base + "/../p1";
    writeConfig(box.configPath,
      `[recall]\nprojects = [${JSON.stringify(base + "/")}, ${JSON.stringify(withParent)}]\n`);
    assert.deepEqual(readRecallAllowlist(box.env), {
      path: box.configPath, projects: [base + "/", withParent], notes: [],
    });
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("the config file has its own registry cap, separate from the per-call path limit", () => {
  const box = makeHome();
  const entries = Array.from({ length: 201 }, (_, i) => join(box.home, "p" + i));
  try {
    writeConfig(box.configPath, `[recall]\nprojects = ${JSON.stringify(entries)}\n`);
    const allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, entries.slice(0, 200));
    assert.equal(allow.notes.length, 1, "one overflow line, not one per dropped entry");
    assert.match(allow.notes[0]!, /1 entry was over the 200-entry cap/);
    assert.ok(!allow.notes[0]!.includes(entries[200]!), "the overflow line does not repeat every dropped path");
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("bad entries are skipped and named; the good ones still apply", () => {
  const box = makeHome();
  const good = join(box.home, "good");
  try {
    writeConfig(box.configPath,
      `[recall]\nprojects = ["relative/path", 42, ${JSON.stringify(good)}, ""]\n`);
    const allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, [good], "only the absolute string survives");
    assert.equal(allow.notes.length, 3);
    assert.match(allow.notes.join("\n"), /"relative\/path".*not an absolute path/);
    assert.match(allow.notes.join("\n"), /42.*entries must be strings/);
    assert.match(allow.notes.join("\n"), /""\s*.*not an absolute path/);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("an entry with a control character or over the length cap is skipped", () => {
  const box = makeHome();
  const good = join(box.home, "good");
  const bad = join(box.home, "bad\tpath");
  const long = join(box.home, "a".repeat(1100));
  try {
    writeConfig(
      box.configPath,
      `[recall]\nprojects = [${JSON.stringify(good)}, ${JSON.stringify(bad)}, ${JSON.stringify(long)}]\n`,
    );
    const allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, [good], "the usable entry still applies");
    assert.match(allow.notes.join("; "), /contains a control character/);
    assert.match(allow.notes.join("; "), /longer than 1024 characters/);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("broken TOML fails closed with a note and never echoes the file body", () => {
  const box = makeHome();
  try {
    writeConfig(box.configPath, `[recall]\nprojects = ["ok"\napi_key = "sk-live-should-not-appear"\n`);
    const allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, []);
    assert.equal(allow.notes.length, 1);
    assert.match(allow.notes[0]!, /TOML parse failed/);
    assert.ok(!allow.notes[0]!.includes("sk-live-should-not-appear"), "a parse fault must not quote the body");
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("an unreadable config fails closed with a note", () => {
  const box = makeHome();
  try {
    mkdirSync(box.configPath, { recursive: true });
    const allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, []);
    assert.equal(allow.notes.length, 1);
    assert.match(allow.notes[0]!, /could not read the file/);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("[recall] that is not a table, or projects that is not an array, is an empty list plus a note", () => {
  const box = makeHome();
  try {
    writeConfig(box.configPath, `recall = "not a table"\n`);
    let allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, []);
    assert.match(allow.notes[0]!, /\[recall\] must be a table/);

    writeConfig(box.configPath, `[recall]\nprojects = "one string"\n`);
    allow = readRecallAllowlist(box.env);
    assert.deepEqual(allow.projects, []);
    assert.match(allow.notes[0]!, /\[recall\]\.projects must be an array/);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("the allowlist is reread on every call, so an edit needs no restart", () => {
  const box = makeHome();
  const first = join(box.home, "first");
  const second = join(box.home, "second");
  try {
    writeConfig(box.configPath, `[recall]\nprojects = [${JSON.stringify(first)}]\n`);
    assert.deepEqual(readRecallAllowlist(box.env).projects, [first]);
    writeConfig(box.configPath, `[recall]\nprojects = [${JSON.stringify(second)}]\n`);
    assert.deepEqual(readRecallAllowlist(box.env).projects, [second], "no process cache");
    writeFileSync(box.configPath, "", "utf8");
    assert.deepEqual(readRecallAllowlist(box.env).projects, [], "an empty file is no list");
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("the limits leaf stays import-free", () => {
  const source = readFileSync(new URL("../src/limits.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m, "the limits leaf must not import anything");
  assert.doesNotMatch(source, /\brequire\(/, "the limits leaf must not require anything");
});
