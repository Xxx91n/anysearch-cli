// scripts/doc-guard-leak.mjs
// Checks that published product directories and unpacked npm tarballs never
// ship the contributor-only `doc-guard.mjs` script or any reference to it.
//
// Design: flat module in `scripts/` — matches `packed-manifest.mjs` and
// `entry-targets.mjs` so `scripts-tree-fixture.mjs` copies it cleanly and both
// `ship-gate.mjs` Step 5 and standalone unit tests share one check.

import fs from "node:fs";
import path from "node:path";

const TEXT_EXT = /\.(?:[cm]?js|ts|json|md|txt|ya?ml|toml|sh|ps1|map)$/i;
const MAX_TEXT_SCAN_BYTES = 20 * 1024 * 1024;
const FORBIDDEN_PATH_RE = /(?:^|[/\\])doc-guard(?:\.mjs)?$|(?:^|[/\\])\.agents[/\\]hooks\.json$|(?:^|[/\\])\.claude[/\\]settings\.json$/i;
const FORBIDDEN_CONTENT_RE = /\bdoc-guard\.mjs\b|\brepo-doc-guard\b|scripts[/\\]hooks[/\\]doc-guard/i;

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
  // Skip true binary blobs (NUL byte) only when they are not UTF-16 text.
  if (buf.includes(0)) return null;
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

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) stack.push(full);
        continue;
      }
      if (FORBIDDEN_PATH_RE.test(rel)) {
        problems.push(`${rel}: forbidden repo doc-guard asset leaked into product package`);
        continue;
      }
      const ext = path.extname(entry.name);
      const hasTextExt = Boolean(ext) && TEXT_EXT.test(entry.name);
      if (ext && !hasTextExt) continue;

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
          if (targetStat.isDirectory()) continue;
          lstat = targetStat;
        } catch {
          problems.push(`${rel}: broken symlink (cannot verify zero doc-guard leaks)`);
          continue;
        }
      }
      if (!lstat.isFile()) continue;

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
      if (content === null) continue;
      const match = content.match(FORBIDDEN_CONTENT_RE);
      if (match) {
        problems.push(`${rel}: contains forbidden repo doc-guard reference (${match[0]})`);
      }
    }
  }

  return problems.sort();
}

/**
 * Shared gate helper called by `scripts/ship-gate.mjs` Step 5 and directly tested.
 *
 * @param {string} pkgDir unpacked tarball directory
 * @param {string} file tarball file label for failure diagnostics
 * @param {string} pkgName package name for pass report
 * @param {(msg: string) => void} fail gate fail callback
 * @param {(level: string, msg: string) => void} report gate report callback
 */
export function assertNoDocGuardLeaks(pkgDir, file, pkgName, fail, report) {
  const leaks = findDocGuardLeaks(pkgDir);
  if (leaks.length > 0) {
    fail(`${file}: ${leaks.join("; ")}`);
    return false;
  }
  report("pass", `${pkgName} no doc-guard leak`);
  return true;
}
