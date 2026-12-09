// scripts/doc-guard-leak.mjs
// Checks that published product directories and unpacked npm tarballs never
// ship the contributor-only `doc-guard.mjs` script or any reference to it.
//
// Design: flat module in `scripts/` — matches `packed-manifest.mjs` and
// `entry-targets.mjs` so `scripts-tree-fixture.mjs` copies it cleanly and both
// `ship-gate.mjs` Step 5 and standalone unit tests share one check.

import fs from "node:fs";
import path from "node:path";

// Known binary extensions skipped during text content scanning (path checks still apply).
const BINARY_EXT = /\.(?:node|png|jpe?g|gif|webp|ico|svgz|wasm|zip|tgz|gz|bz2|xz|tar|pdf|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|db|sqlite3?)$/i;
// Current shipped bundles are a few hundred KB; 20 MB is a fail-closed ceiling for unexpected huge files.
const MAX_TEXT_SCAN_BYTES = 20 * 1024 * 1024;
const FORBIDDEN_PATH_RE = /(?:^|[/\\])doc-guard(?:\.mjs)?$|(?:^|[/\\])\.agents[/\\]hooks\.json$|(?:^|[/\\])\.claude[/\\]settings\.json$/i;
const FORBIDDEN_CONTENT_RE = /\bdoc-guard\.mjs\b|\brepo-doc-guard\b|scripts[/\\]hooks[/\\]doc-guard|\bANS_ALLOW_CORE_DOCS\b|Protected core repo file/i;

function decodeTextBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    const swapped = Buffer.from(body.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  // Non-BOM buffers containing NUL bytes (e.g. BOM-less UTF-16 or mixed blobs):
  // strip NUL bytes and scan ASCII signature strings so leaks cannot hide behind NULs.
  if (buf.includes(0)) return buf.toString("latin1").replace(/\0/g, "");
  return buf.toString("utf8");
}

/**
 * Scan a directory tree for leaked repo doc-guard files or references.
 *
 * @param {string} rootDir directory to scan (e.g. an unpacked tarball or app package dir)
 * @param {{ skipDirs?: string[], maxTextScanBytes?: number }} [options]
 * @returns {string[]} one human-readable problem per leak; empty when clean
 */
export function findDocGuardLeaks(rootDir, options = {}) {
  const skipDirs = new Set(options.skipDirs ?? ["node_modules", ".git"]);
  const maxBytes = options.maxTextScanBytes ?? MAX_TEXT_SCAN_BYTES;
  const problems = [];
  if (!fs.existsSync(rootDir)) {
    return [`${rootDir}: directory does not exist (cannot verify zero doc-guard leaks)`];
  }

  const visitedDirs = new Set();
  try {
    visitedDirs.add(fs.realpathSync(rootDir));
  } catch (err) {
    return [`${rootDir}: unreadable root directory (${err instanceof Error ? err.message : String(err)})`];
  }
  const stack = [rootDir];
  const pushDir = (full, name, rel) => {
    if (skipDirs.has(name)) return;
    try {
      const realDir = fs.realpathSync(full);
      if (!visitedDirs.has(realDir)) {
        visitedDirs.add(realDir);
        stack.push(full);
      }
    } catch (err) {
      problems.push(`${rel}: unreadable directory (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      const relDir = path.relative(rootDir, current).replace(/\\/g, "/") || ".";
      problems.push(`${relDir}: unreadable directory (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (FORBIDDEN_PATH_RE.test(rel)) {
          problems.push(`${rel}: forbidden repo doc-guard directory leaked into product package`);
          continue;
        }
        pushDir(full, entry.name, rel);
        continue;
      }
      if (FORBIDDEN_PATH_RE.test(rel)) {
        problems.push(`${rel}: forbidden repo doc-guard asset leaked into product package`);
        continue;
      }

      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch (err) {
        problems.push(`${rel}: unreadable entry (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      if (lstat.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(full);
          if (targetStat.isDirectory()) {
            pushDir(full, entry.name, rel);
            continue;
          }
          lstat = targetStat;
        } catch {
          problems.push(`${rel}: broken symlink (cannot verify zero doc-guard leaks)`);
          continue;
        }
      }
      if (!lstat.isFile()) continue;
      if (BINARY_EXT.test(entry.name)) continue;

      if (lstat.size > maxBytes) {
        problems.push(`${rel}: exceeds scan size budget (${lstat.size} > ${maxBytes} bytes; cannot verify zero doc-guard leaks)`);
        continue;
      }

      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch (err) {
        problems.push(`${rel}: unreadable file (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      const content = decodeTextBuffer(buf);
      const match = content.match(FORBIDDEN_CONTENT_RE);
      if (match) {
        problems.push(`${rel}: contains forbidden repo doc-guard reference (${match[0]})`);
      }
    }
  }

  return problems.sort();
}

/** Fail the release gate on any doc-guard leak; otherwise report pass. */
export function assertNoDocGuardLeaks(pkgDir, file, pkgName, fail, report) {
  const leaks = findDocGuardLeaks(pkgDir);
  if (leaks.length > 0) {
    fail(`${file} (${pkgName}): ${leaks.join("; ")}`);
    return;
  }
  report("pass", `${pkgName} no doc-guard leak`);
}
