// Refresh the IANA root-zone snapshot the URL gate matches against.
//
// Design: the list is committed rather than fetched at runtime — a hook process
// has to answer offline, and a network round trip inside it would turn every
// tool call into a timeout risk. Updating it is a PR, so the change is reviewable.
//
// Usage: node packages/retriever/scripts/gen-tlds.mjs [--check [--source <file>]]
//   --check writes nothing and exits 1 when the committed snapshot no longer
//   holds the same TLDs as IANA, so it can run on a machine that has network
//   without touching the tree. Only the set is compared: IANA moves the version
//   header every day even when nothing was added or removed, and comparing whole
//   files turned that into a false alarm every Monday (#941).
//   --source reads the list from a file instead of IANA, so both --check
//   verdicts can be pinned in a test without the network.
//
// Exit codes: 0 = the snapshot matches (or was written), 1 = the committed set
// is stale, 2 = an input could not be read, the list was junk, or the flags made
// no sense.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { IANA_URL, compareTldSets, parseIanaList, parseSnapshot, renderSnapshot } from "./tld-snapshot.mjs";

const SOURCE = IANA_URL;
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "tlds.generated.ts");
const REGENERATE = "run node packages/retriever/scripts/gen-tlds.mjs";

// Strict on purpose: `--chekc` used to read as "no --check", which fell through
// to the write branch and overwrote the committed snapshot. A flag the script
// does not know is a mistake, never a request to regenerate.
let options;
try {
  ({ values: options } = parseArgs({
    options: { check: { type: "boolean" }, source: { type: "string" } },
    strict: true,
    allowPositionals: false,
  }));
} catch (e) {
  console.error("gen-tlds: " + (e instanceof Error ? e.message : String(e)));
  process.exit(2);
}

/** "a, b, c" — the first few, then how many were left out. */
function sample(tlds) {
  const shown = tlds.slice(0, 10).join(", ");
  return tlds.length > 10 ? shown + ", and " + (tlds.length - 10) + " more" : shown;
}

let text;
const sourceFile = options.source;
if (sourceFile && options.check !== true) {
  // A refresh always reads IANA: letting a local file overwrite the committed
  // snapshot would put a second, unreviewed way into the tree.
  console.error("gen-tlds: --source only works with --check");
  process.exit(2);
}
if (sourceFile) {
  try {
    text = readFileSync(sourceFile, "utf8");
  } catch (e) {
    console.error("gen-tlds: cannot read " + sourceFile + " — " + (e instanceof Error ? e.message : String(e)));
    process.exit(2);
  }
} else {
  try {
    const res = await fetch(SOURCE, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      console.error("gen-tlds: " + SOURCE + " returned HTTP " + res.status);
      process.exit(2);
    }
    text = await res.text();
  } catch (e) {
    console.error("gen-tlds: could not fetch the IANA list — " + (e instanceof Error ? e.message : String(e)));
    process.exit(2);
  }
}

let fresh;
try {
  fresh = parseIanaList(text);
} catch (e) {
  console.error("gen-tlds: " + (e instanceof Error ? e.message : String(e)));
  process.exit(2);
}

if (options.check === true) {
  let current;
  try {
    current = readFileSync(OUT, "utf8");
  } catch (e) {
    console.error("gen-tlds: cannot read " + OUT + " — " + (e instanceof Error ? e.message : String(e)));
    process.exit(2);
  }
  let committed;
  try {
    committed = parseSnapshot(current);
  } catch (e) {
    console.error("gen-tlds: " + (e instanceof Error ? e.message : String(e)) + " — " + REGENERATE);
    process.exit(2);
  }
  const { added, removed } = compareTldSets(committed.tlds, fresh.tlds);
  if (added.length > 0 || removed.length > 0) {
    const changes = [];
    if (added.length > 0) changes.push("+" + added.length + " added (" + sample(added) + ")");
    if (removed.length > 0) changes.push("-" + removed.length + " removed (" + sample(removed) + ")");
    console.error("gen-tlds: snapshot is stale — " + changes.join(", ") + " — " + REGENERATE);
    process.exit(1);
  }
  // A header that moved on its own is reported, never failed: the set is what
  // the gate matches against, and IANA rewrites that line almost every day.
  const moved = committed.version === fresh.version ? "" : " — IANA header " + fresh.version + ", only the TLD set is compared";
  console.log("gen-tlds: snapshot is current (" + fresh.tlds.length + " TLDs, version " + committed.version + moved + ")");
  process.exit(0);
}

writeFileSync(OUT, renderSnapshot(fresh), "utf8");
console.log("gen-tlds: wrote " + fresh.tlds.length + " TLDs (version " + fresh.version + ") to " + OUT);
