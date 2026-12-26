// scripts/changelog-section.mjs is the one reader of a version's CHANGELOG
// section. Two layers: the pure parser (table-driven shapes, exact versions,
// fail-closed cases) and the thin CLI (spawned for exit codes 0/1/2 and output).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseChangelogSection } from "../changelog-section.mjs";

const SCRIPT = fileURLToPath(new URL("../changelog-section.mjs", import.meta.url));
const CHANGELOG = fileURLToPath(new URL("../../CHANGELOG.md", import.meta.url));
const THEME_040 = "ans_chat 长出研究档位；协议、真配额和工具回填的账";
const TITLE_040 = "## 0.4.0 — 2026-12-25（`ans_chat` 长出研究档位；协议、真配额和工具回填的账）";

function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: path.dirname(SCRIPT),
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function tempChangelog(t, text) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-changelog-section-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "CHANGELOG.md");
  writeFileSync(file, text, "utf8");
  return { dir, file };
}

test("real CHANGELOG: 0.4.0 yields the exact heading, theme, and only its own section", () => {
  const text = readFileSync(CHANGELOG, "utf8");
  const section = parseChangelogSection(text, "0.4.0");
  assert.equal(section.error, undefined);
  assert.equal(section.title, TITLE_040);
  assert.equal(section.theme, THEME_040);
  assert.match(section.body, /^### Changed$/m);
  assert.match(section.body, /### Known limits/);
  assert.doesNotMatch(section.body, /^## /m, "body must not contain another heading");
  assert.doesNotMatch(section.body, /同一行研究账进 MCP 的文本与结构化两半/, "body must stop before the Unreleased detail below");
  assert.match(section.body, /真实多模型行为仍需观察。$/);
});

// Each shape is one accepted heading form from the ticket. The expected theme
// is the literal string the Release title needs.
const themeCases = [
  ["dated full-width brackets", "## 1.2.3 — 2026-01-02（主题）\n\n正文", "主题"],
  ["dated ASCII brackets", "## 1.2.3 — 2026-01-02 (主题)\n\n正文", "主题"],
  ["backticks inside brackets", "## 1.2.3 — 2026-01-02（`主题`）\n\n正文", "主题"],
  ["backticks around the theme", "## 1.2.3 — `主题`\n\n正文", "主题"],
  ["no date", "## 1.2.3 — 主题\n\n正文", "主题"],
  ["old double dash after the date", "## 1.2.3 — 2026-01-02 — r80: 主题——补充\n\n正文", "r80: 主题——补充"],
  ["trailing text after the date", "## 1.2.3 — 2026-01-02 官方文档（主题）\n\n正文", "官方文档（主题）"],
  ["no brackets at all", "## 1.2.3 — 2026-01-02 主题\n\n正文", "主题"],
  ["brackets only wrap the whole theme", "## 1.2.3 — 2026-01-02（a）b（c）\n\n正文", "（a）b（c）"],
  ["nested brackets around the whole theme", "## 1.2.3 — 2026-01-02（（主题））\n\n正文", "主题"],
];

for (const [name, text, expected] of themeCases) {
  test("heading shape: " + name, () => {
    const section = parseChangelogSection(text, "1.2.3");
    assert.equal(section.error, undefined);
    assert.equal(section.theme, expected);
    assert.equal(section.body, "正文");
  });
}

test("CRLF input parses the same and normalizes body line endings", () => {
  const text = "## 1.2.3 — 2026-01-02（主题）\r\n\r\n第一行\r\n第二行\r\n\r\n## 1.2.4 — 2026-01-03（下一个）\r\n\r\n别的\r\n";
  const section = parseChangelogSection(text, "1.2.3");
  assert.equal(section.error, undefined);
  assert.equal(section.theme, "主题");
  assert.equal(section.body, "第一行\n第二行");
});

test("body trimming drops blank padding but keeps trailing spaces on content lines", () => {
  const text = "## 1.2.3 — 2026-01-02（主题）\n\n   \n第一行  \n第二行\n\n   \n## 1.2.4 — 2026-01-03（下一个）\n\n别的\n";
  const section = parseChangelogSection(text, "1.2.3");
  assert.equal(section.error, undefined);
  assert.equal(section.body, "第一行  \n第二行");
});

test("version matching is exact and Unreleased is never a version section", () => {
  const text = [
    "## Unreleased — 2026-01-01（未发布）",
    "",
    "未发布正文",
    "",
    "## 0.4.0 — 2026-01-02（主题）",
    "",
    "0.4.0 正文",
    "",
    "## 0.4.0-rc.1 — 2026-01-03（候选）",
    "",
    "候选正文",
    "",
  ].join("\n");

  assert.equal(parseChangelogSection(text, "0.4.0").theme, "主题");
  assert.match(parseChangelogSection(text, "0.4").error, /no CHANGELOG section for version 0\.4/);
  assert.match(parseChangelogSection(text, "0.4.00").error, /no CHANGELOG section for version 0\.4\.00/);
  assert.match(parseChangelogSection(text, "0.4.0-rc.1").body, /^候选正文$/);
  assert.match(parseChangelogSection(text, "Unreleased").error, /Unreleased is not a version section/);
  assert.match(parseChangelogSection("## Unreleased — 2026-01-01（未发布）\n\n正文", "0.4.0").error, /no CHANGELOG section/);
});

// Every fail-closed path: each must report an error, never an empty success.
const failureCases = [
  ["missing section", "## 1.2.3 — 2026-01-02（主题）\n\n正文", "9.9.9", /no CHANGELOG section for version 9\.9\.9/],
  [
    "duplicate version sections",
    "## 1.2.3 — 2026-01-02（主题）\n\n正文\n\n## 1.2.3 — 2026-01-03（又一）\n\n正文\n",
    "1.2.3",
    /multiple CHANGELOG sections for version 1\.2\.3/,
  ],
  ["empty body at end of file", "## 1.2.3 — 2026-01-02（主题）\n", "1.2.3", /empty body/],
  [
    "whitespace-only body before next heading",
    "## 1.2.3 — 2026-01-02（主题）\n\n   \n\n## 1.2.4 — 2026-01-03（下一个）\n\n别的\n",
    "1.2.3",
    /empty body/,
  ],
  ["bare version heading", "## 1.2.3\n\n正文", "1.2.3", /no extractable theme/],
  ["date but no theme", "## 1.2.3 — 2026-01-02\n\n正文", "1.2.3", /no extractable theme/],
  ["empty brackets", "## 1.2.3 — 2026-01-02（）\n\n正文", "1.2.3", /no extractable theme/],
  ["only backticks", "## 1.2.3 — 2026-01-02（``）\n\n正文", "1.2.3", /no extractable theme/],
];

for (const [name, text, version, pattern] of failureCases) {
  test("fail closed: " + name, () => {
    const section = parseChangelogSection(text, version);
    assert.equal(section.body, undefined);
    assert.equal(section.theme, undefined);
    assert.match(section.error, pattern);
  });
}

test("CLI prints the body, theme, release title, JSON, and notes file with exit 0", (t) => {
  const { dir, file } = tempChangelog(t, "## 1.2.3 — 2026-01-02（`主题`）\n\n第一行\n第二行\n\n## 1.2.4 — 2026-01-03（下一个）\n\n别的\n");

  const body = run(["1.2.3", "--file", file]);
  assert.equal(body.status, 0, body.stderr);
  assert.equal(body.stdout, "第一行\n第二行\n");

  const theme = run(["1.2.3", "--file", file, "--theme"]);
  assert.equal(theme.status, 0, theme.stderr);
  assert.equal(theme.stdout, "主题\n");

  const title = run(["1.2.3", "--file", file, "--title"]);
  assert.equal(title.status, 0, title.stderr);
  assert.equal(title.stdout, "v1.2.3 — 主题\n");

  const json = run(["1.2.3", "--file", file, "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    title: "## 1.2.3 — 2026-01-02（`主题`）",
    theme: "主题",
    body: "第一行\n第二行",
  });

  const notesPath = path.join(dir, "notes.md");
  const notes = run(["1.2.3", "--file", file, "--notes-file", notesPath]);
  assert.equal(notes.status, 0, notes.stderr);
  assert.equal(notes.stdout, "");
  assert.equal(readFileSync(notesPath, "utf8"), "第一行\n第二行\n");
  assert.deepEqual(readdirSync(dir).sort(), ["CHANGELOG.md", "notes.md"]);

  const overwrite = run(["1.2.4", "--file", file, "--notes-file", notesPath]);
  assert.equal(overwrite.status, 0, overwrite.stderr);
  assert.equal(readFileSync(notesPath, "utf8"), "别的\n");
  assert.deepEqual(readdirSync(dir).sort(), ["CHANGELOG.md", "notes.md"]);
});

test("CLI on the real CHANGELOG exits 0 and prints the parser's 0.4.0 theme and title", () => {
  const parsed = parseChangelogSection(readFileSync(CHANGELOG, "utf8"), "0.4.0");
  assert.equal(parsed.error, undefined);

  const theme = run(["0.4.0", "--theme"]);
  assert.equal(theme.status, 0, theme.stderr);
  assert.equal(theme.stdout, parsed.theme + "\n");

  const title = run(["0.4.0", "--title"]);
  assert.equal(title.status, 0, title.stderr);
  assert.equal(title.stdout, "v0.4.0 — " + parsed.theme + "\n");
});

test("CLI exits 1 with empty stdout for every content violation", (t) => {
  const { file } = tempChangelog(
    t,
    "## 1.2.3 — 2026-01-02（主题）\n\n正文\n\n## 1.2.3 — 2026-01-03（重复）\n\n正文\n\n## 1.2.4 — 2026-01-04\n\n正文\n\n## 1.2.5 — 2026-01-05（空）\n\n## 1.2.6 — 2026-01-06（下一个）\n\n别的\n",
  );

  for (const args of [
    ["9.9.9", "--file", file],
    ["1.2.3", "--file", file],
    ["1.2.4", "--file", file],
    ["1.2.5", "--file", file],
    ["1.2.3", "--file", file, "--title"],
    ["1.2.3", "--file", file, "--json"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(" ") + ": " + result.stderr);
    assert.equal(result.stdout, "", "content failure must not print an empty body: " + args.join(" "));
    assert.match(result.stderr, /^changelog-section: /);
  }
});

test("CLI exits 2 when the input or command line cannot be determined", (t) => {
  const { dir, file } = tempChangelog(t, "## 1.2.3 — 2026-01-02（主题）\n\n正文\n");

  const missingFile = run(["1.2.3", "--file", path.join(dir, "nope.md")]);
  assert.equal(missingFile.status, 2, missingFile.stderr);
  assert.equal(missingFile.stdout, "");
  assert.match(missingFile.stderr, /cannot read/);

  for (const args of [
    [],
    ["--file"],
    ["1.2.3", "--bogus"],
    ["1.2.3", "--theme", "--title"],
    ["1.2.3", "--notes-file"],
    ["1.2.3", "--file", file, "--file", file],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, args.join(" ") + ": " + result.stderr);
    assert.equal(result.stdout, "");
  }

  const unwritable = run(["1.2.3", "--file", file, "--notes-file", path.join(dir, "missing-dir", "notes.md")]);
  assert.equal(unwritable.status, 2, unwritable.stderr);
  assert.equal(unwritable.stdout, "");
  assert.match(unwritable.stderr, /cannot write/);
});
