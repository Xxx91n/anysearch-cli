// PI contract group, boundary 1 of 6 (#910; decision #899).
//
// Locks the session-record format anysearch copies by hand:
//   - `CURRENT_SESSION_VERSION` and the 11 entry kinds;
//   - `<timestamp>_<id>.jsonl`, header id and requested handle agree;
//   - the legal fixture is written by the REAL SessionManager of the installed
//     PI, never hand-built;
//   - every damaged sample is that real file with exactly one thing changed,
//     and every refusal names its own problem, including a format version one
//     step above or below this build's.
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
  forkChatSession,
  judgePiSessionRecord,
  findPiSessionRecord,
  lookupPiSessionRecord,
  piSessionKey,
  repairPiSessionTornTail,
} from "../src/pi-session-record";
import {
  createContractHarness,
  contractReply,
  contractStream,
  expectIncludes,
  expectMatch,
  expectNormalized,
  expectSame,
  expectTrue,
  type ContractHarness,
} from "./helpers/pi-contract";

const SESSION_HANDLE = "ans-" + "ab".repeat(16);
const OTHER_HANDLE = "ans-" + "cd".repeat(16);
const RECORD_ID = piSessionKey(SESSION_HANDLE);

let harness: ContractHarness;
let fixturePath: string;
let fixtureRaw: string;

before(async () => {
  harness = await createContractHarness({
    persist: true,
    sessionId: RECORD_ID,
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

function nonBlankLines(raw: string): string[] {
  return raw.split("\n").filter((line) => line.trim().length > 0);
}

function copyCase(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "ans-pi-contract-case-"));
  const path = join(dir, basename(fixturePath));
  writeFileSync(path, fixtureRaw);
  return { dir, path };
}

/** Copy the real record, apply one mutation, and return the bytes as written. */
function copyAndMutate(mutate: (lines: string[]) => void): {
  dir: string;
  path: string;
  untouched: Buffer;
} {
  const { dir, path } = copyCase();
  const lines = fixtureRaw.split("\n");
  mutate(lines);
  writeFileSync(path, lines.join("\n"));
  return { dir, path, untouched: readFileSync(path) };
}

function removeCase(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function expectRefused(
  verdict: ReturnType<typeof judgePiSessionRecord>,
  problem: string,
  path: string,
  untouched: Buffer,
  line?: number,
): void {
  expectSame("problem", verdict.ok ? "ok" : verdict.problem, problem);
  if (line !== undefined) expectSame("line", verdict.ok ? undefined : verdict.line, line);
  expectTrue("judging leaves the file byte-for-byte unchanged", readFileSync(path).equals(untouched));
}

test("a real SessionManager record uses the format this build reads", () => {
  const lines = nonBlankLines(fixtureRaw);
  const header = JSON.parse(lines[0]);

  expectSame("header type", header.type, "session");
  expectSame("header version", header.version, PI_SESSION_FORMAT_VERSION);
  expectSame("header id", header.id, RECORD_ID);
  expectSame("the copied format version still matches the installed SDK",
    PI_SESSION_FORMAT_VERSION, harness.sdk.CURRENT_SESSION_VERSION);

  // Paths and timestamps are normalised: assert the shape, not the temp path
  // or the wall-clock value.
  expectMatch("record file name", basename(fixturePath), /^\d{4}-\d{2}-\d{2}T[\d-]+Z_ans-[0-9a-f]{32}\.jsonl$/);
  expectTrue("the file name ends with the handle", basename(fixturePath).endsWith("_" + RECORD_ID + ".jsonl"));
  expectMatch("header timestamp", header.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  expectNormalized("normalised header", {
    type: header.type,
    version: header.version,
    id: header.id,
    timestamp: header.timestamp,
    cwd: header.cwd,
  }, {
    type: "session",
    version: PI_SESSION_FORMAT_VERSION,
    id: "<session-handle>",
    timestamp: "<timestamp>",
    cwd: "<temp-path>",
  });

  const entries = lines.slice(1).map((line) => JSON.parse(line));
  const firstEntry = entries[0];
  expectNormalized("normalised first entry", {
    id: firstEntry.id,
    timestamp: firstEntry.timestamp,
  }, {
    id: "<entry-id>",
    timestamp: "<timestamp>",
  });
  const kinds = entries.map((entry) => entry.type);
  for (const kind of kinds) {
    expectTrue("entry kind " + kind + " is a known type", PI_SESSION_KNOWN_ENTRY_TYPES.includes(kind));
  }
  expectTrue("the real record carries model setup", kinds.includes("model_change"));
  expectTrue("the real record carries a thinking level", kinds.includes("thinking_level_change"));
  expectTrue("the real record carries a custom entry", kinds.includes("custom"));
  expectTrue("the real record carries a message", kinds.includes("message"));

  const custom = entries.find((entry) => entry.type === "custom");
  expectSame("custom entry identifier", custom?.customType, "anysearch:turn-started");
  const message = entries.find((entry) => entry.type === "message");
  expectSame("message role is carried", typeof message?.message?.role, "string");

  const verdict = judgePiSessionRecord(fixturePath, SESSION_HANDLE);
  expectSame("the real record is accepted", verdict.ok, true);
  expectSame("the real record has no torn tail", verdict.ok ? verdict.tornTail : undefined, undefined);

  const looked = lookupPiSessionRecord(dirname(fixturePath), SESSION_HANDLE);
  expectSame("the lookup finds the record", looked.path, fixturePath);
  expectSame("the lookup accepts the record", looked.verdict.ok, true);
  expectSame("the lookup reports no torn tail",
    looked.verdict.ok ? looked.verdict.tornTail : undefined, undefined);
});

test("the copied known entry types are the 11 kinds this build reads", () => {
  expectSame("known entry types", [...PI_SESSION_KNOWN_ENTRY_TYPES], [
    "branch_summary",
    "compaction",
    "context_edit",
    "custom",
    "custom_message",
    "label",
    "message",
    "model_change",
    "session_info",
    "thinking_level_change",
    "usage",
  ]);
});

test("a broken line in the real record is refused with its line number", () => {
  let index = -1;
  const { dir, path, untouched } = copyAndMutate((lines) => {
    index = lines.findIndex((line, at) => at > 0 && line.trim().length > 0);
    lines[index] = "{not json";
  });
  try {
    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectRefused(verdict, "bad-line", path, untouched, index + 1);
    expectIncludes("the sentence names the line", verdict.ok ? "" : verdict.message,
      "第 " + (index + 1) + " 行");
  } finally {
    removeCase(dir);
  }
});

test("a newer format version in the real record is refused, not guessed", () => {
  const { dir, path, untouched } = copyAndMutate((lines) => {
    const header = JSON.parse(lines[0]);
    header.version = PI_SESSION_FORMAT_VERSION + 1;
    lines[0] = JSON.stringify(header);
  });
  try {
    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectRefused(verdict, "format-mismatch", path, untouched);
    expectIncludes("the sentence names the version it found", verdict.ok ? "" : verdict.message,
      String(PI_SESSION_FORMAT_VERSION + 1));
    expectIncludes("the sentence says to upgrade", verdict.ok ? "" : verdict.message, "升级本程序");
  } finally {
    removeCase(dir);
  }
});

test("an older format version in the real record is refused, not migrated", () => {
  const { dir, path, untouched } = copyAndMutate((lines) => {
    const header = JSON.parse(lines[0]);
    header.version = PI_SESSION_FORMAT_VERSION - 1;
    lines[0] = JSON.stringify(header);
  });
  try {
    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectRefused(verdict, "format-mismatch", path, untouched);
    expectIncludes("the sentence names the older version", verdict.ok ? "" : verdict.message,
      String(PI_SESSION_FORMAT_VERSION - 1));
    expectIncludes("the sentence says which version can open it", verdict.ok ? "" : verdict.message, "更旧");
  } finally {
    removeCase(dir);
  }
});

test("an entry kind this build does not know is refused", () => {
  let index = -1;
  const { dir, path, untouched } = copyAndMutate((lines) => {
    index = lines.findIndex((line, at) => at > 0 && line.trim().length > 0);
    const entry = JSON.parse(lines[index]);
    entry.type = "contract-unknown-entry";
    lines[index] = JSON.stringify(entry);
  });
  try {
    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectRefused(verdict, "unknown-event", path, untouched, index + 1);
    expectIncludes("the sentence names the unknown kind", verdict.ok ? "" : verdict.message,
      "contract-unknown-entry");
  } finally {
    removeCase(dir);
  }
});

test("a header id that disagrees with the handle is refused", () => {
  const { dir, path, untouched } = copyAndMutate((lines) => {
    const header = JSON.parse(lines[0]);
    header.id = piSessionKey(OTHER_HANDLE);
    lines[0] = JSON.stringify(header);
  });
  try {
    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectRefused(verdict, "identity-mismatch", path, untouched);
  } finally {
    removeCase(dir);
  }
});

test("a torn tail on the real record is reported, then cut exactly", () => {
  const { dir, path } = copyCase();
  try {
    const fragment = '{"type":"message","id":"contract-torn';
    writeFileSync(path, fixtureRaw + fragment);
    const beforeRepair = readFileSync(path);

    const verdict = judgePiSessionRecord(path, SESSION_HANDLE);
    expectSame("a half-written last line is not a failure", verdict.ok, true);
    expectSame("torn tail line", verdict.ok ? verdict.tornTail?.line : undefined,
      fixtureRaw.split("\n").length);
    expectSame("torn tail bytes", verdict.ok ? verdict.tornTail?.bytes : undefined,
      Buffer.byteLength(fragment));
    expectTrue("judging a torn tail does not cut it", readFileSync(path).equals(beforeRepair));

    expectTrue("repair cuts the fragment", repairPiSessionTornTail(path, verdict));
    expectSame("repair leaves exactly the real record", readFileSync(path, "utf8"), fixtureRaw);
    expectSame("re-judging the repaired record", judgePiSessionRecord(path, SESSION_HANDLE).ok, true);
  } finally {
    removeCase(dir);
  }
});

// A candidate-version run reuses this file unchanged; the failure report names
// the first mismatched field and the versions it ran under.

test("fork copies a healthy real record and leaves the original untouched", () => {
  const { dir, path } = copyCase();
  try {
    const before = readFileSync(path);
    const forkId = "chat-session-fork-healthy";
    forkChatSession(dir, SESSION_HANDLE, forkId);

    const forkPath = findPiSessionRecord(dir, forkId);
    expectTrue("the fork names its own record", forkPath !== undefined);
    const forkRaw = readFileSync(forkPath!, "utf8");
    const forkLines = nonBlankLines(forkRaw);
    const forkHeader = JSON.parse(forkLines[0]);
    expectSame("the fork header points at the new handle", forkHeader.id, piSessionKey(forkId));
    expectSame("the fork keeps every entry", forkLines.slice(1).join("\n"), nonBlankLines(fixtureRaw).slice(1).join("\n"));
    expectTrue("the source record is byte-for-byte unchanged", readFileSync(path).equals(before));
    expectSame("the fork itself is accepted", judgePiSessionRecord(forkPath!, forkId).ok, true);
  } finally {
    removeCase(dir);
  }
});

test("fork refuses a source record the judge refuses", () => {
  const { dir, path, untouched } = copyAndMutate((lines) => {
    lines[1] = "{not json";
  });
  try {
    let refusal = "";
    try {
      forkChatSession(dir, SESSION_HANDLE, "chat-session-fork-refused");
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    expectIncludes("the refusal carries the judge's sentence", refusal, "第 2 行");
    expectTrue("the source is byte-for-byte unchanged", readFileSync(path).equals(untouched));
    expectSame("no fork record was created", findPiSessionRecord(dir, "chat-session-fork-refused"), undefined);
  } finally {
    removeCase(dir);
  }
});
