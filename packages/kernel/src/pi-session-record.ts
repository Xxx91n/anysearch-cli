// Owns the on-disk shape of a session record: file name and key, directory
// scan, format and entry checks, torn-tail repair, and the fork copy.
//
// Only a type import comes from PI, and it is erased at build time: a command
// that never opens a session does not load the SDK. The format constant is
// compared with the installed SDK the first time the SDK is loaded; list and
// judgment paths deliberately do not pay that load. The entry map is checked at
// compile time by its mapped type.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

// Stable PI session id per AnySearch session handle. Hashing keeps arbitrary
// visible-ASCII handles out of file names.
export function piSessionKey(sessionId: string): string {
  return "ans-" + createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

// Design: read PI's bounded JSONL headers — listAll reads every transcript
// and silently skips files on errors, which can create a second conversation
// under an existing handle after restart.
function readPiSessionId(file: string): string {
  const fd = openSync(file, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(4096);
    const limit = 1024 * 1024;
    let scanned = 0;
    let pending = "";
    const parseLine = (line: string): string | undefined => {
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { return undefined; }
      if (!entry || typeof entry !== "object" || (entry as { type?: unknown }).type !== "session" ||
          typeof (entry as { id?: unknown }).id !== "string") {
        throw new Error("会话记录的开头不是有效的会话信息：" + file);
      }
      return (entry as { id: string }).id;
    };
    while (scanned < limit) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, limit - scanned), null);
      if (count === 0) {
        const id = parseLine(pending + decoder.end());
        if (id) return id;
        throw new Error("会话记录没有有效的会话信息：" + file);
      }
      scanned += count;
      pending += decoder.write(buffer.subarray(0, count));
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const id = parseLine(line);
        if (id) return id;
      }
    }
    const probe = Buffer.allocUnsafe(1);
    if (readSync(fd, probe, 0, 1, null) === 0) {
      const id = parseLine(pending + decoder.end());
      if (id) return id;
    }
    throw new Error("会话记录的开头太长，无法确定会话：" + file);
  } finally { closeSync(fd); }
}

/**
 * What the directory says about one handle.
 *
 * Absent, unreadable and duplicate stay separate: each needs a different
 * answer, and one structured verdict keeps the list and the resume agreed.
 */
type PiSessionRecordClaim =
  /** No file claims this handle. */
  | { kind: "absent" }
  /** Exactly one file claims it. `unreadable` is set when its header could not be read. */
  | { kind: "one"; path: string; unreadable?: unknown }
  /** More than one file claims it. Choosing one could hide part of a chat. */
  | { kind: "many"; paths: string[] };

/**
 * Scan the record directory once and answer, per handle, which file claims it.
 *
 * A file claims a handle two ways: the id in its header and the id in its name.
 * They can disagree (a copy, a manual rename), and both claims are kept so such
 * a file is FOUND and then refused by the identity check rather than reading as
 * "this session never existed" — "wrong" and "absent" are different answers.
 *
 * A file whose header cannot be read but whose name claims this handle is
 * reported as unreadable for that handle: it could be this session's record, and
 * answering "absent" would let the caller start a fresh conversation under a
 * handle that already has one.
 *
 * The public functions below take the host's session handle and hash it here;
 * callers do not build record keys of their own.
 */
function scanPiSessionRecords(dir: string): (key: string) => PiSessionRecordClaim {
  let files: string[];
  try { files = readdirSync(dir); }
  catch (error: any) {
    if (error?.code === "ENOENT") return () => ({ kind: "absent" });
    throw error;
  }
  const byHeader = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const unreadableByName = new Map<string, unknown>();
  const push = (map: Map<string, string[]>, key: string, path: string): void => {
    const matches = map.get(key) ?? [];
    matches.push(path);
    map.set(key, matches);
  };
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const namedKey = file.match(/_(ans-[0-9a-f]{32})\.jsonl$/)?.[1];
    const path = join(dir, file);
    if (namedKey) push(byName, namedKey, path);
    try {
      push(byHeader, readPiSessionId(path), path);
    } catch (error) {
      // Only a file whose NAME claims the handle can be attributed to it. A
      // stray unreadable file with no name (or another session's name) says
      // nothing about this handle, and letting it fail every lookup would stop
      // brand-new chats over a file they never touch.
      if (namedKey) unreadableByName.set(namedKey, error);
    }
  }
  return (key: string): PiSessionRecordClaim => {
    // One path can claim the key both ways; that is one record, not two.
    const paths = [...new Set([...(byHeader.get(key) ?? []), ...(byName.get(key) ?? [])])];
    if (paths.length > 1) return { kind: "many", paths };
    const unreadable = unreadableByName.get(key);
    // An unreadable file that names the handle: the name gives its path, and a
    // missing name means it cannot be this handle's record at all.
    if (unreadable !== undefined) {
      const named = byName.get(key)?.[0];
      return named ? { kind: "one", path: named, unreadable } : { kind: "absent" };
    }
    return paths.length === 1 ? { kind: "one", path: paths[0]! } : { kind: "absent" };
  };
}

/** The one sentence every "several files claim this handle" refusal uses. */
const AMBIGUOUS_RECORD_MESSAGE = "同一个会话有多份对话记录，要人工核对是哪一份";

/**
 * More than one file claims the session handle. Retrying cannot pick the real
 * record, so the user has to.
 */
export class AmbiguousSessionRecordError extends Error {
  constructor(readonly key: string, readonly paths: string[]) {
    // The paths are what a person compares; the hashed handle stays out.
    super(AMBIGUOUS_RECORD_MESSAGE + "：" + paths.join("、"));
    this.name = "AmbiguousSessionRecordError";
  }
}

/**
 * Find one PI record for a host session handle. Check again under the caller's
 * session lock before use.
 */
export function findPiSessionRecord(dir: string, sessionId: string): string | undefined {
  const key = piSessionKey(sessionId);
  const claim = scanPiSessionRecords(dir)(key);
  if (claim.kind === "many") throw new AmbiguousSessionRecordError(key, claim.paths);
  if (claim.kind === "absent") return undefined;
  if (claim.unreadable !== undefined) throw claim.unreadable;
  return claim.path;
}

/**
 * The one session-record format this build reads.
 *
 * PI's own `CURRENT_SESSION_VERSION` is 3 for the 1.8.0 release we run. The
 * constant is copied rather than imported because importing the SDK at module
 * load would pay its multi-second evaluation for every command. A version above
 * OR below this one is refused; the first-load check in pi-sdk and the contract
 * test pin the copy to the installed SDK. The check runs when the SDK is first
 * loaded, not when `ans chat --list` or a record judgment runs.
 */
export const PI_SESSION_FORMAT_VERSION = 3;

/**
 * Entry kinds this build reads, as a map keyed by PI's own
 * `SessionEntry["type"]`. A new upstream kind makes this literal fail to
 * satisfy its mapped type, so `pnpm -r check` reds before a record carrying it
 * could be half-understood.
 */
const PI_SESSION_ENTRY_TYPES: { readonly [K in SessionEntry["type"]]: true } = {
  message: true,
  thinking_level_change: true,
  model_change: true,
  usage: true,
  compaction: true,
  branch_summary: true,
  custom: true,
  custom_message: true,
  context_edit: true,
  label: true,
  session_info: true,
};

/** Sorted so the exported order does not depend on the literal's key order. */
export const PI_SESSION_KNOWN_ENTRY_TYPES: readonly SessionEntry["type"][] =
  (Object.keys(PI_SESSION_ENTRY_TYPES) as SessionEntry["type"][]).sort();

/** Why a record cannot be used. Each one gets its own sentence for the user. */
export type PiSessionRecordProblem =
  | "missing"
  | "unreadable"
  | "empty"
  | "bad-line"
  | "format-mismatch"
  | "unknown-event"
  | "identity-mismatch"
  /** Several files claim this handle; a person has to decide which is real. */
  | "ambiguous";

/**
 * What one record says about itself, as a verdict.
 *
 * A torn tail is NOT a failure: it is the half-written last line of an append
 * that died, so it carries no fact. The verdict still names it, because the
 * caller must cut it off before the next append — otherwise every later line
 * lands behind a fragment that no reader can parse, and one failed write locks
 * the conversation for good.
 */
export type PiSessionRecordVerdict =
  | { ok: true; tornTail?: { line: number; bytes: number } }
  | { ok: false; problem: PiSessionRecordProblem; message: string; line?: number };

/** A record's location and what it says. Never throws: a broken one is a verdict. */
export interface PiSessionRecordLookup {
  /** Where the record is, when one was found at all. */
  path?: string;
  verdict: PiSessionRecordVerdict;
}

function refuse(problem: PiSessionRecordProblem, message: string, line?: number): PiSessionRecordVerdict {
  return line === undefined ? { ok: false, problem, message } : { ok: false, problem, message, line };
}

/**
 * The id a record's file name claims. PI writes `<timestamp>_<sessionId>.jsonl`,
 * so the id is the part after the last underscore; a name with no underscore
 * claims the whole stem, which will not match a real handle.
 */
function idFromFileName(path: string): string {
  const stem = basename(path).replace(/\.jsonl$/i, "");
  const cut = stem.lastIndexOf("_");
  return cut === -1 ? stem : stem.slice(cut + 1);
}

/**
 * 最后一行没写完的部分占多少字节。
 *
 * 按文件原始字节算，不按解码后的文字算：一个汉字被切成一半时，解码会变成替换字符，
 * 再编码就多出一两个字节，切下去会把上一行的换行符也削掉，下轮就丢一条真消息。
 * 片段就是最后一个换行符之后的内容；整个文件没有换行符时返回 undefined，由调用方拒绝。
 */
function tornTailBytes(raw: Buffer): number | undefined {
  const lastNewline = raw.lastIndexOf(0x0a);
  if (lastNewline === -1) return undefined;
  return raw.length - lastNewline - 1;
}

/**
 * Read one whole session record and say what it is, without touching the file.
 *
 * This is the one place that decides whether a conversation can be handed to
 * PI. PI's own loader skips a malformed line and keeps going, which is right
 * for an append-only log and wrong for RESURRECTING a conversation: the model
 * would answer as if the lost turn never happened. So the whole file is judged
 * here, in this order, and the first problem stops it:
 *
 *   1. can the file be read at all;
 *   2. is it empty;
 *   3. is the header the first complete line, with a version we know;
 *   4. do the header id, the file-name id and the requested handle all agree;
 *   5. does every remaining complete line parse, and is every event kind known.
 *
 * A last segment with no terminating newline is the torn tail of an interrupted
 * append: it is dropped from the judgment and reported for repair, never
 * treated as a fact.
 */
export function judgePiSessionRecord(path: string, sessionId: string): PiSessionRecordVerdict {
  const expectedKey = piSessionKey(sessionId);
  let raw: Buffer;
  try { raw = readFileSync(path); }
  catch (e: any) { return refuse("unreadable", "会话记录读不出来：" + (e?.message || String(e))); }
  const text = raw.toString("utf8");
  if (!text.trim()) return refuse("empty", "会话记录是空的，没有可以续的内容");

  // A file that ends without a newline has an unfinished last line. Judge the
  // complete lines only; the fragment is reported so the caller can cut it.
  // The byte count comes from the raw bytes, never from the decoded string —
  // see tornTailBytes above.
  const segments = text.split("\n");
  const complete = text.endsWith("\n") ? segments.slice(0, -1) : segments;
  let tornTail: { line: number; bytes: number } | undefined;
  if (!text.endsWith("\n")) {
    const tail = complete[complete.length - 1] ?? "";
    if (tail.trim()) {
      const bytes = tornTailBytes(raw);
      // No newline anywhere: not one complete line exists, so there is nothing
      // to cut back to and nothing to read. Say that instead of trimming the
      // file to zero and calling it either empty or repaired.
      if (bytes === undefined) {
        return refuse("unreadable", "会话记录里没有一行是写完的，读不出任何内容：" + path);
      }
      tornTail = { line: complete.length, bytes };
      complete.pop();
    } else {
      complete.pop();
    }
  }

  const nonBlank = complete
    .map((line, index) => ({ line, number: index + 1 }))
    .filter((entry) => entry.line.trim());

  const headerLine = nonBlank[0];
  if (!headerLine) return refuse("empty", "会话记录是空的，没有可以续的内容");

  let header: any;
  try { header = JSON.parse(headerLine.line); }
  catch {
    return refuse("unreadable",
      "会话记录第 " + headerLine.number + " 行写的是文件开头，但读不懂。这个文件不是可用的会话记录：" + path);
  }
  if (!header || typeof header !== "object" || header.type !== "session" || typeof header.id !== "string") {
    return refuse("unreadable", "会话记录的开头不是有效的会话信息：" + path);
  }

  // Design: a version that differs in either direction is refused, not
  // migrated — PI would migrate an older record into a shape nobody judged,
  // and a newer event kind would have to be guessed. A missing version is
  // PI's format 1, which is also not this build's.
  const version = typeof header.version === "number" ? header.version : 1;
  if (version !== PI_SESSION_FORMAT_VERSION) {
    const nextStep = version < PI_SESSION_FORMAT_VERSION
      ? "这份记录更旧，请用写下它的那个版本打开；本程序不迁移。"
      : "这份记录更新，请升级本程序后再打开。";
    return refuse("format-mismatch",
      "会话记录的格式版本是 " + version + "，本程序只认 " + PI_SESSION_FORMAT_VERSION +
      "。" + nextStep + "：" + path);
  }

  const namedId = idFromFileName(path);
  if (header.id !== expectedKey || namedId !== expectedKey) {
    return refuse("identity-mismatch",
      "会话记录的身份对不上：记录里写的是 " + header.id + "，文件名里写的是 " + namedId +
      "，要打开的是 " + expectedKey + "。拒绝打开，原文件未改动：" + path);
  }

  for (const { line, number } of nonBlank.slice(1)) {
    let entry: any;
    try { entry = JSON.parse(line); }
    catch { return refuse("bad-line", "会话记录第 " + number + " 行坏了，读不出一条完整记录：" + path, number); }
    const type = entry && typeof entry === "object" ? (entry as { type?: unknown }).type : undefined;
    if (typeof type !== "string" || !PI_SESSION_KNOWN_ENTRY_TYPES.some((known) => known === type)) {
      return refuse("unknown-event",
        "会话记录第 " + number + " 行是一种本程序不认识的事件（" + String(type) +
        "），不猜它的意思，拒绝打开：" + path, number);
    }
  }

  return tornTail ? { ok: true, tornTail } : { ok: true };
}

/**
 * One short sentence for a verdict, for places that list many records and
 * cannot print a full paragraph for each (the session list).
 */
export function describePiSessionVerdict(verdict: PiSessionRecordVerdict): string {
  if (verdict.ok) return verdict.tornTail ? "尾行断在第 " + verdict.tornTail.line + " 行，下次写入前会切掉" : "正常";
  switch (verdict.problem) {
    case "missing": return "没有对话记录";
    case "unreadable": return "对话记录读不出来";
    case "empty": return "对话记录是空的";
    case "bad-line": return "对话记录坏了（第 " + (verdict.line ?? 0) + " 行）";
    case "format-mismatch": return "对话记录的格式版本与本程序不一致，不能打开";
    case "unknown-event": return "对话记录里有本程序不认识的内容（第 " + (verdict.line ?? 0) + " 行）";
    case "identity-mismatch": return "对话记录的身份对不上";
    case "ambiguous": return AMBIGUOUS_RECORD_MESSAGE;
  }
}

/**
 * Cut off the unfinished last line, and nothing else.
 *
 * The caller holds the session write lock; without it, an append that landed
 * after the judgment would be deleted. Re-measure the newline instead of using
 * the verdict's byte count, which described the file at judgment time. Returns
 * whether bytes were removed.
 */
export function repairPiSessionTornTail(path: string, verdict: PiSessionRecordVerdict): boolean {
  if (!verdict.ok || !verdict.tornTail) return false;
  let raw: Buffer;
  try { raw = readFileSync(path); }
  catch { return false; }
  // Nothing to cut if the file now ends with a newline: the line was finished,
  // so the fragment the verdict named no longer exists.
  const lastNewline = raw.lastIndexOf(0x0a);
  if (lastNewline === -1 || lastNewline === raw.length - 1) return false;
  truncateSync(path, lastNewline + 1);
  return true;
}

/** 把扫描结论变成判决。判决只在这里拼，列表和续聊说的是同一句话。 */
function verdictFromClaim(claim: PiSessionRecordClaim, sessionId: string): PiSessionRecordLookup {
  // 句子里不带 key：那是哈希出来的句柄，人看不懂也用不上，调用方已经显示了会话 id。
  if (claim.kind === "absent") {
    return { verdict: refuse("missing", "没有这段会话的对话记录") };
  }
  if (claim.kind === "many") {
    return { verdict: refuse("ambiguous", AMBIGUOUS_RECORD_MESSAGE) };
  }
  // The name claims this handle but the header could not be read. The path is
  // still reported: a caller asking "does this session have a transcript?" must
  // see "yes, and it is damaged", or it would start a fresh empty conversation
  // under a handle that already has one.
  if (claim.unreadable !== undefined) {
    const message = claim.unreadable instanceof Error ? claim.unreadable.message : String(claim.unreadable);
    return { path: claim.path, verdict: refuse("unreadable", message) };
  }
  return { path: claim.path, verdict: judgePiSessionRecord(claim.path, sessionId) };
}

/**
 * Locate one session's record and judge it, without throwing.
 *
 * Nothing here guesses: the claim decides, and a claim that cannot be settled
 * (two files, an unreadable header) becomes its own refusal. Throwing instead
 * would leave each caller to re-derive the case, which is how a list ends up
 * saying "fine" about a record a resume refuses.
 */
export function lookupPiSessionRecord(dir: string, sessionId: string): PiSessionRecordLookup {
  const key = piSessionKey(sessionId);
  let claim: PiSessionRecordClaim;
  try { claim = scanPiSessionRecords(dir)(key); }
  catch (error: any) {
    // The directory itself cannot be listed. Nothing about this handle can be
    // claimed either way, so say so rather than "missing".
    return { verdict: refuse("unreadable", "会话记录目录读不出来：" + (error?.message || String(error))) };
  }
  return verdictFromClaim(claim, sessionId);
}

/**
 * A verdict function for a whole session list, from ONE directory scan.
 *
 * Scanning the directory per listed row makes the list quadratic, and the point
 * of the list is to show many conversations at once. The returned function gives
 * exactly the verdict `lookupPiSessionRecord` would for each handle, so a listed
 * row and a resume can never disagree — including the refusals for a duplicate
 * record or an unreadable one.
 *
 * The scan happens on the first call, not when this reader is constructed: a
 * run that never resumes a record (a normal `ans chat` question) pays nothing.
 */
export function sessionVerdictsForDir(dir: string): (sessionId: string) => PiSessionRecordVerdict {
  let scan: ((key: string) => PiSessionRecordClaim) | undefined;
  let scanError: unknown;
  let scanned = false;
  return (sessionId: string) => {
    if (!scanned) {
      scanned = true;
      try { scan = scanPiSessionRecords(dir); }
      catch (error) { scanError = error; }
    }
    if (!scan) {
      const message = scanError instanceof Error ? scanError.message : String(scanError);
      return refuse("unreadable", "会话记录目录读不出来：" + message);
    }
    const key = piSessionKey(sessionId);
    return verdictFromClaim(scan(key), sessionId).verdict;
  };
}

/** Snapshot complete appends into a new handle without opening PI on the source. */
export function forkChatSession(dir: string, sourceId: string, newId: string): void {
  if (!newId || newId === sourceId) throw new Error("fork 必须使用新的显式会话句柄。");
  const sourceKey = piSessionKey(sourceId), newKey = piSessionKey(newId);
  if (findPiSessionRecord(dir, newId)) throw new Error("新句柄已有对话记录，不能覆盖。");
  const source = findPiSessionRecord(dir, sourceId);
  if (!source) throw new Error("找不到原会话的对话记录，无法 fork。");
  // Design: the fork copy runs the resume judgment first — copying a record
  // this build would refuse would hand the user a second conversation built
  // from a history nobody can read.
  const verdict = judgePiSessionRecord(source, sourceId);
  if (!verdict.ok) throw new Error(verdict.message + "。本次没有 fork，原文件未改动。");
  const fd = openSync(source, "r");
  let snapshot: Buffer;
  try {
    // Design: capture one file size, then read only that prefix — the owner may
    // still append while the person chooses. A partial last line is uncommitted
    // and is omitted in the copy; the original is never repaired or truncated.
    const bytes = Buffer.alloc(fstatSync(fd).size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const read = bytes.subarray(0, offset);
    snapshot = read.subarray(0, read.lastIndexOf(10) + 1);
  } finally { closeSync(fd); }
  const lines = snapshot.toString("utf8").trimEnd().split("\n");
  const entries = lines.map((line, i) => {
    try { return JSON.parse(line); }
    catch { throw new Error("原会话第 " + (i + 1) + " 行无法解析，不能 fork。"); }
  });
  const header = entries[0];
  if (header?.type !== "session" || header.id !== sourceKey) throw new Error("原会话身份不一致，不能 fork。");
  entries[0] = { ...header, id: newKey, parentSession: source };
  const text = JSON.stringify(entries[0]) + "\n" + lines.slice(1).map(line => line + "\n").join("");
  // Exclusive creation also protects against two callers choosing the same id.
  writeFileSync(join(dir, "fork_" + newKey + ".jsonl"), text, { flag: "wx", mode: 0o600 });
}
