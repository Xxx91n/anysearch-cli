// #941: freshness is the TLD set, not the file. IANA moves the version header
// every day, so a byte-for-byte comparison called the snapshot stale every
// Monday while the set had not changed at all. The IANA text is injected here,
// so no row below touches the network and none depends on what IANA published
// this morning.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareTldSets, parseIanaList, parseSnapshot, renderSnapshot } from "../scripts/tld-snapshot.mjs";

const CLI = fileURLToPath(new URL("../scripts/gen-tlds.mjs", import.meta.url));
const COMMITTED = fileURLToPath(new URL("../src/tlds.generated.ts", import.meta.url));

/** The committed set, as the file on disk holds it. */
const committed = parseSnapshot(readFileSync(COMMITTED, "utf8"));

/** An IANA list in the shape the real one arrives in. */
function ianaText(tlds, version = "2099010100") {
  const header = "# Version " + version + ", Last Updated Thu Jan  1 07:07:01 2099 UTC";
  return [header, ...tlds.map((t) => t.toUpperCase())].join("\n") + "\n";
}

function writeIana(t, text) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-gen-tlds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "tlds-alpha-by-domain.txt");
  writeFileSync(file, text);
  return file;
}

function check(t, args) {
  const result = spawnSync(process.execPath, [CLI, "--check", ...args], { encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("the same TLDs under a newer version header are current, not stale", () => {
  const fresh = parseIanaList(ianaText(committed.tlds, "2099010100"));
  assert.deepEqual(compareTldSets(committed.tlds, fresh.tlds), { added: [], removed: [] });
});

test("one TLD that IANA added is named as added", () => {
  const fresh = parseIanaList(ianaText([...committed.tlds, "zzz-example"]));
  assert.deepEqual(compareTldSets(committed.tlds, fresh.tlds), { added: ["zzz-example"], removed: [] });
});

test("one TLD that IANA dropped is named as removed", () => {
  const fresh = parseIanaList(ianaText(committed.tlds.filter((t) => t !== "com")));
  assert.deepEqual(compareTldSets(committed.tlds, fresh.tlds), { added: [], removed: ["com"] });
});

test("case and arrival order in the IANA file are not a change", () => {
  const shuffled = [...committed.tlds].reverse().map((t) => t.toUpperCase());
  assert.deepEqual(parseIanaList(ianaText(shuffled)).tlds, committed.tlds);
});

test("a header it cannot read stops the run instead of guessing", () => {
  assert.throws(() => parseIanaList("AAA\nBBB\n"), /cannot read the version header/);
});

test("a truncated list is refused, not written", () => {
  assert.throws(() => parseIanaList(ianaText(["com", "org"])), /only 2 entries/);
});

test("the snapshot reads back as the set and version that were written", () => {
  const written = renderSnapshot({ version: "2099010100", lastUpdated: "Thu Jan  1 07:07:01 2099 UTC", tlds: committed.tlds });
  assert.deepEqual(parseSnapshot(written), { version: "2099010100", tlds: committed.tlds });
});

test("a snapshot without the generated shape is unreadable, not empty", () => {
  assert.throws(() => parseSnapshot("export const TLD_SNAPSHOT: ReadonlySet<string> = new Set([]);\n"), /TLD_SNAPSHOT_VERSION/);
  assert.throws(() => parseSnapshot('export const TLD_SNAPSHOT_VERSION = "2099010100";\n'), /TLD_SNAPSHOT/);
});

test("--check exits 0 when only IANA's version header moved", (t) => {
  const source = writeIana(t, ianaText(committed.tlds, "2099010100"));
  const { status, stdout, stderr } = check(t, ["--source", source]);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /snapshot is current \(1435 TLDs/);
});

test("--check exits 1 and says to regenerate when the set grew", (t) => {
  const source = writeIana(t, ianaText([...committed.tlds, "zzz-example"]));
  const { status, stderr } = check(t, ["--source", source]);
  assert.equal(status, 1);
  assert.match(stderr, /snapshot is stale — \+1 added \(zzz-example\)/);
  assert.match(stderr, /run node packages\/retriever\/scripts\/gen-tlds\.mjs/);
});

test("--check exits 1 when the set shrank", (t) => {
  const source = writeIana(t, ianaText(committed.tlds.filter((x) => x !== "com")));
  const { status, stderr } = check(t, ["--source", source]);
  assert.equal(status, 1);
  assert.match(stderr, /-1 removed \(com\)/);
});

test("--check exits 2 when the source cannot be read", (t) => {
  const { status, stderr } = check(t, ["--source", path.join(os.tmpdir(), "ans-gen-tlds-missing.txt")]);
  assert.equal(status, 2);
  assert.match(stderr, /gen-tlds: cannot read/);
});
