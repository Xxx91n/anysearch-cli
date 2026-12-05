// PI contract group, boundary 1 of 6 (#910; decision #899).
//
// Locks the session-record format anysearch copies by hand:
//   - `CURRENT_SESSION_VERSION` and the 11 entry kinds;
//   - `<timestamp>_<id>.jsonl`, header id and requested handle agree;
//   - the legal fixture is written by the REAL SessionManager of the installed
//     PI, never hand-built;
//   - every damaged sample is that real file with exactly one thing changed,
//     and every refusal names its own problem.
//
// The full resume/fork/repair behaviour belongs to the record module
// (`pi-session-*.test.ts`, #911/#912). This file only locks PI's data shape and
// the judgment anysearch makes before handing the file to PI.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { after, before, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  PI_SESSION_FORMAT_VERSION,
  PI_SESSION_KNOWN_ENTRY_TYPES,
  judgePiSessionRecord,
  lookupPiSessionRecord,
  repairPiSessionTornTail,
} from "../src/pi-session";
import {
  createContractHarness,
  contractReply,
  contractStream,
  expectMatch,
  expectSame,
  expectTrue,
  type ContractHarness,
} from "./helpers/pi-contract";

const KEY = "ans-" + "ab".repeat(16);
const OTHER_KEY = "ans-" + "cd".repeat(16);

let harness: ContractHarness;
let fixturePath: string;
let fixtureRaw: string;

before(async () => {
  harness = await createContractHarness({
    persist: true,
    sessionId: KEY,
    stream: () => contractStream(contractReply("record fixture answer")),
  });
  // A custom entry is part of the format anysearch itself writes; the real
  // SessionManager must be able to persist it next to its own setup entries.
  harness.sessionManager.appendCustomEntry("anysearch:turn-started");
  await harness.session.prompt("record fixture question", { expandPromptTemplates: false });
  const written = harness.sessionManager.getSessionFile();
  if (!written) throw new Error("the real SessionManager wrote no record file");
  fixturePath = written;
  fixtureRaw = readFileSync(written, "utf8");
});

after(() => harness?.cleanup());

function copyCase(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "ans-pi-contract-case-"));
  const path = join(dir, basename(fixturePath));
  writeFileSync(path, fixtureRaw);
  return { dir, path };
}

function completeLines(raw: string): string[] {
  return raw.split("\n").filter((line) => line.trim().length > 0);
}

test("a real SessionManager record uses the format this build reads", () => {
  const lines = completeLines(fixtureRaw);
  const header = JSON.parse(lines[0]);

  expectSame("header type", header.type, "session");
  expectSame("header version", header.version, PI_SESSION_FORMAT_VERSION);
  expectSame("header id", header.id, KEY);
  expectSame("the copied format version still matches the installed SDK",
    PI_SESSION_FORMAT_VERSION, harness.sdk.CURRENT_SESSION_VERSION);

  // Paths and timestamps are normalised: assert the shape, not the temp path
  // or the wall-clock value.
  expectMatch("record file name", basename(fixturePath), /^\d{4}-\d{2}-\d{2}T[\d-]+Z_ans-[0-9a-f]{32}\.jsonl$/);
  expectTrue("the file name ends with the handle", basename(fixturePath).endsWith("_" + KEY + ".jsonl"));
  expectMatch("header timestamp", header.timestamp, /^\d{4}-\d{2}-\d{2}T/);

  const entries = lines.slice(1).map((line) => JSON.parse(line));
  const kinds = entries.map((entry) => entry.type);
  for (const kind of kinds) {
    expectTrue("entry kind " + kind + " is in the copied whitelist", PI_SESSION_KNOWN_ENTRY_TYPES.includes(kind));
  }
  expectTrue("the real record carries model setup", kinds.includes("model_change"));
  expectTrue("the real record carries a thinking level", kinds.includes("thinking_level_change"));
  expectTrue("the real record carries a custom entry", kinds.includes("custom"));
  expectTrue("the real record carries a message", kinds.includes("message"));

  const custom = entries.find((entry) => entry.type === "custom");
  expectSame("custom entry identifier", custom?.customType, "anysearch:turn-started");
  const message = entries.find((entry) => entry.type === "message");
  expectSame("message role is carried", typeof message?.message?.role, "string");

  expectSame("the real record is accepted", judgePiSessionRecord(fixturePath, KEY), { ok: true });
  const looked = lookupPiSessionRecord(dirname(fixturePath), KEY);
  expectSame("the lookup finds the record", looked.path, fixturePath);
  expectSame("the lookup agrees with the judgment", looked.verdict, { ok: true });
});

test("the copied entry whitelist is the 11 kinds this build reads", () => {
  expectSame("entry whitelist", [...PI_SESSION_KNOWN_ENTRY_TYPES], [
    "message",
    "thinking_level_change",
    "model_change",
    "usage",
    "compaction",
    "branch_summary",
    "custom",
    "custom_message",
    "context_edit",
    "label",
    "session_info",
  ]);
});

test("a broken line in the real record is refused with its line number", () => {
  const { dir, path } = copyCase();
  try {
    const lines = fixtureRaw.split("\n");
    const index = lines.findIndex((line, at) => at > 0 && line.trim().length > 0);
    lines[index] = "{not json";
    writeFileSync(path, lines.join("\n"));
    const untouched = readFileSync(path);

    const verdict = judgePiSessionRecord(path, KEY);
    expectSame("problem", verdict.ok ? "ok" : verdict.problem, "bad-line");
    expectSame("line", verdict.ok ? undefined : verdict.line, index + 1);
    expectTrue("the sentence names the line",
      !verdict.ok && verdict.message.includes("第 " + (index + 1) + " 行"));
    expectTrue("judging leaves the file byte-for-byte unchanged", readFileSync(path).equals(untouched));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("a newer format version in the real record is refused, not guessed", () => {
  const { dir, path } = copyCase();
  try {
    const lines = fixtureRaw.split("\n");
    const header = JSON.parse(lines[0]);
    header.version = PI_SESSION_FORMAT_VERSION + 1;
    lines[0] = JSON.stringify(header);
    writeFileSync(path, lines.join("\n"));
    const untouched = readFileSync(path);

    const verdict = judgePiSessionRecord(path, KEY);
    expectSame("problem", verdict.ok ? "ok" : verdict.problem, "newer-format");
    expectTrue("the sentence names the version it found",
      !verdict.ok && verdict.message.includes(String(PI_SESSION_FORMAT_VERSION + 1)));
    expectTrue("judging leaves the file byte-for-byte unchanged", readFileSync(path).equals(untouched));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("an entry kind this build does not know is refused", () => {
  const { dir, path } = copyCase();
  try {
    const lines = fixtureRaw.split("\n");
    const index = lines.findIndex((line, at) => at > 0 && line.trim().length > 0);
    const entry = JSON.parse(lines[index]);
    entry.type = "contract-unknown-entry";
    lines[index] = JSON.stringify(entry);
    writeFileSync(path, lines.join("\n"));
    const untouched = readFileSync(path);

    const verdict = judgePiSessionRecord(path, KEY);
    expectSame("problem", verdict.ok ? "ok" : verdict.problem, "unknown-event");
    expectSame("line", verdict.ok ? undefined : verdict.line, index + 1);
    expectTrue("the sentence names the unknown kind",
      !verdict.ok && verdict.message.includes("contract-unknown-entry"));
    expectTrue("judging leaves the file byte-for-byte unchanged", readFileSync(path).equals(untouched));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("a header id that disagrees with the handle is refused", () => {
  const { dir, path } = copyCase();
  try {
    const lines = fixtureRaw.split("\n");
    const header = JSON.parse(lines[0]);
    header.id = OTHER_KEY;
    lines[0] = JSON.stringify(header);
    writeFileSync(path, lines.join("\n"));
    const untouched = readFileSync(path);

    const verdict = judgePiSessionRecord(path, KEY);
    expectSame("problem", verdict.ok ? "ok" : verdict.problem, "identity-mismatch");
    expectTrue("judging leaves the file byte-for-byte unchanged", readFileSync(path).equals(untouched));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("a torn tail on the real record is reported, then cut exactly", () => {
  const { dir, path } = copyCase();
  try {
    const fragment = '{"type":"message","id":"contract-torn';
    writeFileSync(path, fixtureRaw + fragment);
    const beforeRepair = readFileSync(path);

    const verdict = judgePiSessionRecord(path, KEY);
    expectSame("a half-written last line is not a failure", verdict.ok, true);
    expectSame("torn tail line", verdict.ok ? verdict.tornTail?.line : undefined,
      fixtureRaw.split("\n").length);
    expectSame("torn tail bytes", verdict.ok ? verdict.tornTail?.bytes : undefined,
      Buffer.byteLength(fragment));
    expectTrue("judging a torn tail does not cut it", readFileSync(path).equals(beforeRepair));

    expectTrue("repair cuts the fragment", repairPiSessionTornTail(path, verdict));
    expectSame("repair leaves exactly the real record", readFileSync(path, "utf8"), fixtureRaw);
    expectSame("re-judging the repaired record", judgePiSessionRecord(path, KEY), { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// A candidate-version run reuses this file unchanged; the failure report names
// the first mismatched field and the PI pin the run declared.
