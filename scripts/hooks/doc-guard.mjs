#!/usr/bin/env node
// Local dev pre-tool hook that guards core repository docs and the guard's own
// files against casual edits during normal coding sessions.
//
// Usage:
//   node scripts/hooks/doc-guard.mjs --host <antigravity|claude|codebuddy|codex>
//
// Environment:
//   ANS_ALLOW_CORE_DOCS=1  Bypass the guard on all hosts (explicit opt-in).
//   DOC_GUARD_ROOT=<dir>   Override repository root (for tests).
//
// Exit codes:
//   0  Always exits 0 so hosts read stdout JSON (fail-open on invalid input;
//      Codex ignores exit 2 on older builds and requires JSON deny on stdout).
//
// Design: native ask/force_ask (Codex -> deny) — interactive hosts confirm
// with the human (`force_ask` on Antigravity prevents accidental "always
// allow"), while Codex silently allows `ask` and must degrade to `deny` with
// an `ANS_ALLOW_CORE_DOCS=1` hint.
// Design: lives in `scripts/hooks/` instead of `apps/plugin/` — keeps
// contributor-only repo guards strictly out of published npm packages (#768).
// Design: repo-local configs only — only `.agents/hooks.json` and
// `.claude/settings.json` are committed; user global host configs are untouched.
// Design: shell inspection is a lightweight tripwire for accidental writes —
// pre-execution patch scans read on-disk patch files before the command runs;
// deterministic CI (`scripts/check-docs-hygiene.mjs`) remains the hard backstop.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PROTECTED_LIST = [
  "README.md",
  "README.zh-CN.md",
  "AGENTS.md",
  "GLOSSARY.md",
  "scripts/hooks/doc-guard.mjs",
  ".claude/settings.json",
  ".agents/hooks.json",
  ".codebuddy/settings.json",
  ".codex/hooks.json",
];
const PROTECTED_EXACT = new Set(PROTECTED_LIST);
const PROTECTED_LOWER = new Map(PROTECTED_LIST.map((rel) => [rel.toLowerCase(), rel]));

const FILE_EDIT_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const SHELL_TOOLS = new Set([
  "bash",
  "run_command",
  "shell",
  "shell_command",
  "exec_command",
  "local_shell",
]);

function askReason(fileList) {
  return `Protected core repo file (${fileList}). Confirm this task really needs to edit it, or set ANS_ALLOW_CORE_DOCS=1.`;
}

const HOST_POLICIES = {
  antigravity: {
    // Antigravity runs project hooks with cwd set to `.agents/`; fall back to
    // repoRoot when stdin omits workspacePaths/cwd.
    fallbackToRepoRoot: true,
    // Antigravity treats empty `{}` on PreToolUse as DENY; always emit explicit allow.
    allowOutput: () => ({ decision: "allow" }),
    guardOutput: (fileList) => ({
      decision: "force_ask",
      reason: askReason(fileList),
    }),
  },
  claude: {
    fallbackToRepoRoot: false,
    guardOutput: (fileList) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: askReason(fileList),
      },
    }),
  },
  codebuddy: {
    fallbackToRepoRoot: false,
    guardOutput: (fileList) => ({
      hookSpecificOutput: {
        permissionDecision: "ask",
        permissionDecisionReason: askReason(fileList),
      },
    }),
  },
  codex: {
    fallbackToRepoRoot: false,
    guardOutput: (fileList) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Protected core repo file (${fileList}). Codex does not support interactive ask prompts; set ANS_ALLOW_CORE_DOCS=1 if this edit is intentional.`,
      },
    }),
  },
};

function parseHostArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--host" && typeof argv[i + 1] === "string") {
      return argv[i + 1].toLowerCase();
    }
    if (argv[i].startsWith("--host=")) {
      return argv[i].slice("--host=".length).toLowerCase();
    }
  }
  return "";
}

function toPosixSlashes(p) {
  return String(p).replace(/\\/g, "/");
}

function isWindowsDrivePath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

function realpathBestEffort(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinks / Windows 8.3 short
    // paths in the parent directory still resolve even for not-yet-created files.
    const tail = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync.native(current);
        return path.join(realAncestor, ...tail);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function defaultRepoRoot() {
  if (process.env.DOC_GUARD_ROOT) {
    const override = process.env.DOC_GUARD_ROOT.trim();
    if (process.platform !== "win32" && isWindowsDrivePath(override)) {
      return toPosixSlashes(override).replace(/\/+$/, "");
    }
    return realpathBestEffort(override);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return realpathBestEffort(path.resolve(here, "..", ".."));
}

function normalizeRelativeToRoot(rawPath, baseDir, repoRoot) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;

  const isWinStyle = trimmed.includes("\\") || isWindowsDrivePath(trimmed);
  const slashNorm = toPosixSlashes(trimmed).replace(/\/+$/, "") || "/";

  // Handle cross-platform Windows absolute paths when running on POSIX tests.
  if (process.platform !== "win32" && isWindowsDrivePath(slashNorm)) {
    const normRoot = toPosixSlashes(repoRoot).replace(/\/+$/, "");
    if (slashNorm.toLowerCase() === normRoot.toLowerCase()) {
      return { rel: ".", caseInsensitive: true };
    }
    if (slashNorm.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) {
      return { rel: slashNorm.slice(normRoot.length + 1), caseInsensitive: true };
    }
    return null;
  }

  const candidate = path.isAbsolute(slashNorm)
    ? slashNorm
    : path.resolve(baseDir, slashNorm);

  const realCandidate = realpathBestEffort(candidate);
  const rel = path.relative(repoRoot, realCandidate);
  if (rel === "" || rel === ".") {
    return { rel: ".", caseInsensitive: process.platform === "win32" || isWinStyle };
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return {
    rel: toPosixSlashes(rel).replace(/^\.\//, "").replace(/\/+$/, ""),
    caseInsensitive: process.platform === "win32" || isWinStyle,
  };
}

function matchProtectedPath(rawPath, baseDir, repoRoot) {
  const info = normalizeRelativeToRoot(rawPath, baseDir, repoRoot);
  if (!info || info.rel === ".") return null;
  if (info.caseInsensitive) {
    return PROTECTED_LOWER.get(info.rel.toLowerCase()) ?? null;
  }
  return PROTECTED_EXACT.has(info.rel) ? info.rel : null;
}

// Used only for destructive/directory-moving commands (`rm`, `mv`, `del`, etc.)
// so `rm -rf scripts` or `mv scripts /tmp` cannot wipe protected guard files.
function matchProtectedOrAncestor(rawPath, baseDir, repoRoot) {
  const info = normalizeRelativeToRoot(rawPath, baseDir, repoRoot);
  if (!info) return null;
  if (info.rel === ".") return "<repo root>";
  const exact = info.caseInsensitive
    ? PROTECTED_LOWER.get(info.rel.toLowerCase())
    : (PROTECTED_EXACT.has(info.rel) ? info.rel : null);
  if (exact) return exact;

  const prefix = (info.caseInsensitive ? info.rel.toLowerCase() : info.rel) + "/";
  for (const target of PROTECTED_LIST) {
    const cmp = info.caseInsensitive ? target.toLowerCase() : target;
    if (cmp.startsWith(prefix)) return target;
  }
  return null;
}

function isPathWithin(targetPath, dirPath) {
  const realTarget = realpathBestEffort(targetPath);
  const realDir = realpathBestEffort(dirPath);
  const rel = path.relative(realDir, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isInsideRepo(dirPath, repoRoot) {
  const info = normalizeRelativeToRoot(dirPath, repoRoot, repoRoot);
  return info !== null;
}

function scanUnifiedDiffFile(patchArg, baseDir, repoRoot, matched, { fileBaseDir = baseDir, scopeDir = null } = {}) {
  if (!isInsideRepo(baseDir, repoRoot)) return true;
  const patchFile = path.isAbsolute(toPosixSlashes(patchArg))
    ? path.resolve(toPosixSlashes(patchArg))
    : path.resolve(fileBaseDir, toPosixSlashes(patchArg));
  try {
    const stat = fs.statSync(patchFile);
    if (!stat.isFile()) return false;
    if (stat.size > 1024 * 1024) {
      process.stderr.write(`[doc-guard] patch file exceeds 1MB scan limit (${patchArg}); requesting confirmation.\n`);
      return false;
    }
    const body = fs.readFileSync(patchFile, "utf8");
    const diffPathRe = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)|^rename (?:from|to)\s+([^\r\n]+)/gm;
    let dm;
    while ((dm = diffPathRe.exec(body)) !== null) {
      const candidate = (dm[1] ?? dm[2] ?? "").trim();
      if (!candidate || candidate === "/dev/null") continue;
      let hit = matchProtectedPath(candidate, baseDir, repoRoot);
      // In `git apply` from a subdirectory without `--directory`, Git also accepts
      // repo-root-relative paths that lie within `scopeDir` (e.g. `cd scripts && git apply`
      // with `a/scripts/hooks/doc-guard.mjs`), while ignoring root paths outside `scopeDir`.
      if (!hit && scopeDir && isPathWithin(path.resolve(repoRoot, toPosixSlashes(candidate)), scopeDir)) {
        hit = matchProtectedPath(candidate, repoRoot, repoRoot);
      }
      if (hit) matched.add(hit);
    }
    return true;
  } catch {
    process.stderr.write(`[doc-guard] cannot scan patch file (${patchArg}); requesting confirmation.\n`);
    return false;
  }
}

function urlBasename(rawUrl) {
  if (!/^https?:\/\//i.test(rawUrl)) return "";
  try {
    const u = new URL(rawUrl);
    const seg = u.pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(seg);
  } catch {
    return "";
  }
}

function extractPatchTargets(patchText) {
  if (typeof patchText !== "string") return [];
  const targets = [];
  const re = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$|^\*\*\*\s+Move\s+to:\s+(.+?)\s*$/gm;
  let match;
  while ((match = re.exec(patchText)) !== null) {
    const filePath = (match[1] ?? match[2] ?? "").trim();
    if (filePath) targets.push(filePath);
  }
  return targets;
}

function isEscapedAt(text, index) {
  let backslashes = 0;
  for (let j = index - 1; j >= 0 && text[j] === "\\"; j--) backslashes++;
  return backslashes % 2 === 1;
}

function tokenizeSimple(segment) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    if (m[1] !== undefined) {
      tokens.push(m[1].replace(/\\(["\\])/g, "$1"));
    } else {
      tokens.push(m[2] ?? m[3]);
    }
  }
  return tokens;
}

function splitShellSegments(command) {
  const segments = [];
  let current = "";
  let quote = "";
  let prevWasPipe = false;
  const pushSegment = (nextIsPipe) => {
    const text = current.trim();
    if (text) {
      segments.push({ text, inPipeline: prevWasPipe || nextIsPipe });
    }
    current = "";
    prevWasPipe = nextIsPipe;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && (quote === "'" || !isEscapedAt(command, i))) {
        quote = "";
      }
      continue;
    }
    if ((ch === "'" || ch === '"') && !isEscapedAt(command, i)) {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === "\n" || ch === ";") && !isEscapedAt(command, i)) {
      pushSegment(false);
      continue;
    }
    if (
      !isEscapedAt(command, i) &&
      ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|"))
    ) {
      pushSegment(false);
      i++;
      continue;
    }
    if (ch === "|" && !isEscapedAt(command, i)) {
      // `>|` is bash noclobber redirection, not a pipeline separator.
      if (i > 0 && command[i - 1] === ">" && !isEscapedAt(command, i - 1)) {
        current += ch;
        continue;
      }
      pushSegment(true);
      continue;
    }
    current += ch;
  }
  pushSegment(false);
  return segments;
}

function readShellToken(segment, start) {
  let i = start;
  while (i < segment.length && /\s/.test(segment[i])) i++;
  let token = "";
  if (segment[i] === '"' || segment[i] === "'") {
    const q = segment[i++];
    while (i < segment.length && segment[i] !== q) {
      if (q === '"' && segment[i] === "\\" && i + 1 < segment.length) i++;
      token += segment[i++];
    }
    if (segment[i] === q) i++;
  } else {
    while (i < segment.length && !/[\s;|&<>]/.test(segment[i])) {
      token += segment[i++];
    }
  }
  return { token, next: i };
}

// Quote- and escape-aware redirection extraction:
// - catches `echo hi>README.md` and `echo x >& README.md`
// - captures input redirection `< file.patch` (for `patch -p1 < file.patch`)
// - ignores `>`/`<` inside quoted search patterns (`rg "a > README.md" src/`)
//   and backslash-escaped `>` (`grep a\>b README.md`)
// - only treats `>&` as fd duplication when followed directly by a digit or `-` (`2>&1`, `>&-`).
function extractRedirections(segment) {
  const targets = [];
  const inputTargets = [];
  let stripped = "";
  let quote = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (quote) {
      stripped += ch;
      if (ch === quote && (quote === "'" || !isEscapedAt(segment, i))) {
        quote = "";
      }
      i++;
      continue;
    }
    if ((ch === "'" || ch === '"') && !isEscapedAt(segment, i)) {
      quote = ch;
      stripped += ch;
      i++;
      continue;
    }
    if (ch === "<" && !isEscapedAt(segment, i)) {
      // Skip heredoc (`<<`) / herestring (`<<<`) operators without recording delimiter as a file.
      if (segment[i + 1] === "<") {
        while (segment[i] === "<") {
          stripped += segment[i++];
        }
        continue;
      }
      const { token, next } = readShellToken(segment, i + 1);
      if (token) inputTargets.push(token);
      stripped += " ";
      i = next;
      continue;
    }
    if (ch === ">" && !isEscapedAt(segment, i)) {
      // Trim optional standalone fd prefix (`1`, `2`, `12`, `&`) immediately before `>`.
      stripped = stripped.replace(/(?:^|\s)(?:[0-9]+|&)$/, (m) => (/\s/.test(m[0]) ? m[0] : ""));
      i++;
      if (segment[i] === ">" || segment[i] === "|") {
        i++;
      } else if (segment[i] === "&") {
        // `>&1` / `>&2` / `>&-` is fd duplication; `>& file` writes stdout+stderr to `file`.
        if (i + 1 < segment.length && /[0-9-]/.test(segment[i + 1])) {
          i++;
          while (i < segment.length && !/\s/.test(segment[i])) i++;
          stripped += " ";
          continue;
        }
        i++;
      }
      const { token, next } = readShellToken(segment, i);
      if (token) targets.push(token);
      stripped += " ";
      i = next;
      continue;
    }
    stripped += ch;
    i++;
  }
  return { targets, inputTargets, stripped };
}

function extractScriptLiteralPaths(segment) {
  const hits = [];
  for (const re of [/"([^"\r\n]+)"/g, /'([^'\r\n]+)'/g]) {
    let m;
    while ((m = re.exec(segment)) !== null) {
      hits.push(m[1]);
    }
  }
  return hits;
}

const SCRIPT_WRITE_HINT = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|truncate|unlink|unlinkSync|rmSync|renameSync|write_text|write_bytes|Set-Content|Add-Content|Out-File|Remove-Item)\b|\bopen\s*\([^)]*,\s*["'][wax+]/i;

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const SUBSHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "cmd", "pwsh", "powershell"]);
const APPLY_VALUE_FLAGS = new Set(["-p", "-C", "--exclude", "--whitespace"]);
const PATCH_VALUE_FLAGS = new Set(["-p", "-F", "-g", "-r", "-B", "-Y", "-z", "-V"]);
const TRUNCATE_VALUE_FLAGS = new Set(["-s", "-r", "--size", "--reference"]);
const GIT_APPLY_INFO_FLAGS = new Set(["-h", "--help"]);
const GIT_APPLY_READONLY_FLAGS = new Set(["--check", "--stat", "--numstat", "--summary"]);
const PATCH_INFO_FLAGS = new Set(["-h", "--help", "-v", "--version"]);
// Cap recursive subshell unwrapping (`bash -c`, `sh -c`, `eval`, etc.) to bound parsing cost.
const MAX_SUBSHELL_DEPTH = 3;

// Extracts output targets from curl/wget flags, supporting separate (`-o file`),
// attached (`-ofile`, `-sLofile`), long (`--output=file`), and URL basename fallback.
function extractDownloadTargets(args, { shortOut, longOut, shortRemote = null, longRemote = null, defaultRemote = false }) {
  const targets = [];
  let explicitOut = false;
  let useRemoteName = defaultRemote;
  const attachedRe = new RegExp(`^-[sSLkifnqrvcaJ46gIN]*?${shortOut}(.*)$`);
  const remoteRe = shortRemote ? new RegExp(`^-[sSLkifnqrvcaJ46gIN]*${shortRemote}[sSLkifnqrvcaJ46gIN]*$`) : null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === longOut && args[i + 1]) {
      explicitOut = true;
      targets.push(args[++i]);
      continue;
    }
    if (arg.startsWith(`${longOut}=`)) {
      explicitOut = true;
      targets.push(arg.slice(longOut.length + 1));
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      const m = attachedRe.exec(arg);
      if (m) {
        explicitOut = true;
        if (m[1]) targets.push(m[1]);
        else if (args[i + 1]) targets.push(args[++i]);
        continue;
      }
      if (remoteRe && remoteRe.test(arg)) {
        useRemoteName = true;
        continue;
      }
    }
    if (longRemote && (arg === longRemote || arg === `${longRemote}-all`)) {
      useRemoteName = true;
    }
  }

  if (useRemoteName && !(defaultRemote && explicitOut)) {
    for (const arg of args) {
      const base = urlBasename(arg);
      if (base) targets.push(base);
    }
  }
  return targets;
}

function findProtectedTargetsInCommand(command, initialCwd, repoRoot, depth = 0) {
  if (typeof command !== "string" || !command.trim() || depth > MAX_SUBSHELL_DEPTH) return [];
  const matched = new Set();
  let cwd = initialCwd;

  const checkToken = (token) => {
    const hit = matchProtectedPath(token, cwd, repoRoot);
    if (hit) matched.add(hit);
  };
  const checkDestructiveToken = (token) => {
    const hit = matchProtectedOrAncestor(token, cwd, repoRoot);
    if (hit) matched.add(hit);
  };

  for (const { text: trimmed, inPipeline } of splitShellSegments(command)) {
    if (!trimmed) continue;

    // 1. Track simple `cd <dir>` only when outside a pipeline (pipeline segments run in subshells).
    const cdMatch = /^(?:cd|Set-Location)\s+(?:-[A-Za-z]+\s+)*("[^"]+"|'[^']+'|\S+)\s*$/i.exec(trimmed);
    if (cdMatch) {
      if (!inPipeline) {
        const nextDir = cdMatch[1].replace(/^["']|["']$/g, "");
        if (nextDir && nextDir !== "-") {
          cwd = path.isAbsolute(toPosixSlashes(nextDir))
            ? path.resolve(toPosixSlashes(nextDir))
            : path.resolve(cwd, toPosixSlashes(nextDir));
        }
      }
      continue;
    }

    // 2. Quote- and escape-aware shell redirections: >, >>, 1>, 2>, &>, >&, >|, <
    const { targets: redirTargets, inputTargets, stripped: withoutRedir } = extractRedirections(trimmed);
    for (const target of redirTargets) checkToken(target);

    const tokens = tokenizeSimple(withoutRedir);
    if (tokens.length === 0) continue;

    // Skip leading env assignments (`FOO=bar cmd ...`) and `env [FOO=bar ...] cmd ...`.
    let idx = 0;
    while (idx < tokens.length) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
        idx++;
        continue;
      }
      const maybeEnv = path.basename(toPosixSlashes(tokens[idx])).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
      if (maybeEnv === "env") {
        idx++;
        while (idx < tokens.length && (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) {
          idx++;
        }
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;

    const rawCmd = path.basename(toPosixSlashes(tokens[idx])).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
    const args = tokens.slice(idx + 1);

    // 2b. Unwrap subshell wrappers (`bash -c "..."`, `sh -c '...'`, `eval ...`, `pwsh -Command ...`).
    if (rawCmd === "eval") {
      for (const hit of findProtectedTargetsInCommand(args.join(" "), cwd, repoRoot, depth + 1)) {
        matched.add(hit);
      }
      continue;
    }
    if (SUBSHELL_COMMANDS.has(rawCmd)) {
      for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if ((/^-(?:command|c)$/i.test(flag) || flag.toLowerCase() === "/c" || /^-[a-zA-Z]*c$/.test(flag)) && args[i + 1]) {
          for (const hit of findProtectedTargetsInCommand(args[i + 1], cwd, repoRoot, depth + 1)) {
            matched.add(hit);
          }
          break;
        }
      }
      // `pwsh -c` / `-Command` was unwrapped above; other pwsh forms (e.g. `-File`, `-EncodedCommand`)
      // fall through only to the inline-script literal hint below, while POSIX shells stop here.
      if (rawCmd !== "pwsh" && rawCmd !== "powershell") continue;
    }

    // 3. tee [-a] <file...>
    if (rawCmd === "tee") {
      for (const arg of args) {
        if (!arg.startsWith("-")) checkToken(arg);
      }
      continue;
    }

    // 4. sed -i / --in-place
    if (rawCmd === "sed") {
      const hasInPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a));
      if (hasInPlace) {
        for (const arg of args) {
          if (!arg.startsWith("-")) checkToken(arg);
        }
      }
      continue;
    }

    // 5. cp / mv / install: supports both `<src...> <dest>` and `-t <dir> <src...>`.
    if (rawCmd === "cp" || rawCmd === "mv" || rawCmd === "install" || rawCmd === "copy-item" || rawCmd === "move-item") {
      const isMove = rawCmd === "mv" || rawCmd === "move-item";
      let targetDir = null;
      const positional = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if ((arg === "-t" || arg === "--target-directory") && args[i + 1]) {
          targetDir = args[++i];
        } else if (arg.startsWith("--target-directory=")) {
          targetDir = arg.slice("--target-directory=".length);
        } else if (!arg.startsWith("-")) {
          positional.push(arg);
        }
      }
      if (targetDir) {
        for (const src of positional) {
          if (isMove) checkDestructiveToken(src);
          checkToken(path.join(targetDir, path.basename(toPosixSlashes(src))));
        }
      } else if (positional.length >= 2) {
        const dest = positional[positional.length - 1];
        const sources = positional.slice(0, -1);
        checkToken(dest);
        for (const src of sources) {
          if (isMove) checkDestructiveToken(src);
          checkToken(path.join(dest, path.basename(toPosixSlashes(src))));
        }
      }
      continue;
    }

    // 6. Destructive file/directory commands: rm / unlink / truncate / del / Remove-Item
    if (rawCmd === "rm" || rawCmd === "unlink" || rawCmd === "truncate" || rawCmd === "del" || rawCmd === "erase" || rawCmd === "remove-item") {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (rawCmd === "truncate" && TRUNCATE_VALUE_FLAGS.has(arg) && args[i + 1]) {
          i++;
          continue;
        }
        if (!arg.startsWith("-")) checkDestructiveToken(arg);
      }
      continue;
    }

    // 7. PowerShell file writers: Set-Content / Add-Content / Out-File
    if (rawCmd === "set-content" || rawCmd === "add-content" || rawCmd === "out-file") {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (/^-(?:path|literalpath|filepath)$/i.test(arg) && args[i + 1]) {
          checkToken(args[++i]);
        } else if (!arg.startsWith("-")) {
          checkToken(arg);
        }
      }
      continue;
    }

    // 8. git working-tree overwrite subcommands (`checkout`, `restore`, `apply`, `reset --hard`, `switch -f`).
    if (rawCmd === "git") {
      let gitIdx = 0;
      let gitDir = cwd;
      while (gitIdx < args.length && args[gitIdx].startsWith("-")) {
        const flag = args[gitIdx];
        if (flag === "-C" && args[gitIdx + 1]) {
          const next = toPosixSlashes(args[++gitIdx]);
          gitDir = path.isAbsolute(next) ? path.resolve(next) : path.resolve(gitDir, next);
        } else if (GIT_GLOBAL_VALUE_FLAGS.has(flag) && args[gitIdx + 1]) {
          gitIdx++;
        }
        gitIdx++;
      }
      const sub = (args[gitIdx] ?? "").toLowerCase();
      const subArgs = args.slice(gitIdx + 1);
      if (sub === "checkout" || sub === "restore" || sub === "rm") {
        for (const arg of subArgs) {
          if (arg === "--" || arg.startsWith("-")) continue;
          const hit = matchProtectedOrAncestor(arg, gitDir, repoRoot);
          if (hit) matched.add(hit);
        }
      } else if (sub === "mv") {
        const positional = subArgs.filter((arg) => arg !== "--" && !arg.startsWith("-"));
        if (positional.length >= 2) {
          const dest = positional[positional.length - 1];
          const destHit = matchProtectedPath(dest, gitDir, repoRoot);
          if (destHit) matched.add(destHit);
          for (const src of positional.slice(0, -1)) {
            const srcHit = matchProtectedOrAncestor(src, gitDir, repoRoot);
            if (srcHit) matched.add(srcHit);
            const movedHit = matchProtectedPath(path.join(dest, path.basename(toPosixSlashes(src))), gitDir, repoRoot);
            if (movedHit) matched.add(movedHit);
          }
        }
      } else if (sub === "reset") {
        if (subArgs.includes("--hard") && isInsideRepo(gitDir, repoRoot)) {
          matched.add("<repo root>");
        }
      } else if (sub === "switch") {
        if (subArgs.some((a) => a === "-f" || a === "--force" || a === "--discard-changes") && isInsideRepo(gitDir, repoRoot)) {
          matched.add("<repo root>");
        }
      } else if (sub === "apply") {
        if (subArgs.some((a) => GIT_APPLY_INFO_FLAGS.has(a))) continue;
        // `--check`/`--stat`/`--numstat`/`--summary` are read-only unless `--apply` is also passed.
        if (subArgs.some((a) => GIT_APPLY_READONLY_FLAGS.has(a)) && !subArgs.includes("--apply")) {
          continue;
        }
        let directoryArg = null;
        const includeVals = [];
        const patchArgs = [];
        let readsStdin = false;
        for (let i = 0; i < subArgs.length; i++) {
          const arg = subArgs[i];
          if (arg === "--directory" && subArgs[i + 1]) {
            directoryArg = toPosixSlashes(subArgs[++i]);
          } else if (arg.startsWith("--directory=")) {
            directoryArg = toPosixSlashes(arg.slice("--directory=".length));
          } else if (arg === "--include" && subArgs[i + 1]) {
            includeVals.push(subArgs[++i]);
          } else if (arg.startsWith("--include=")) {
            includeVals.push(arg.slice("--include=".length));
          } else if (APPLY_VALUE_FLAGS.has(arg) && subArgs[i + 1]) {
            i++;
          } else if (arg === "-") {
            readsStdin = true;
          } else if (!arg.startsWith("-")) {
            patchArgs.push(arg);
          }
        }
        const applyDir = directoryArg
          ? (path.isAbsolute(directoryArg) ? path.resolve(directoryArg) : path.resolve(gitDir, directoryArg))
          : gitDir;
        const scopeDir = directoryArg ? null : gitDir;
        for (const val of includeVals) {
          if (!isInsideRepo(applyDir, repoRoot)) break;
          let hit = matchProtectedOrAncestor(val, applyDir, repoRoot);
          if (!hit && scopeDir && isPathWithin(path.resolve(repoRoot, toPosixSlashes(val)), scopeDir)) {
            hit = matchProtectedOrAncestor(val, repoRoot, repoRoot);
          }
          if (hit) matched.add(hit);
        }
        let sawPatchSource = false;
        let hasUnscannablePatch = false;
        for (const arg of patchArgs) {
          sawPatchSource = true;
          const directHit = matchProtectedPath(arg, applyDir, repoRoot);
          if (directHit) matched.add(directHit);
          if (!scanUnifiedDiffFile(arg, applyDir, repoRoot, matched, { fileBaseDir: gitDir, scopeDir })) {
            hasUnscannablePatch = true;
          }
        }
        // Shell `<` redirection resolves relative to shell `cwd`, not `git -C` dir.
        for (const inputPatch of inputTargets) {
          sawPatchSource = true;
          if (!scanUnifiedDiffFile(inputPatch, applyDir, repoRoot, matched, { fileBaseDir: cwd, scopeDir })) {
            hasUnscannablePatch = true;
          }
        }
        // Piped stdin (`cat p.patch | git apply` or `git apply -`) or unreadable/uncreated patch files have unknown targets.
        if ((readsStdin || !sawPatchSource || hasUnscannablePatch) && isInsideRepo(applyDir, repoRoot)) {
          matched.add("<repo root>");
        }
      }
      continue;
    }

    // 9. dd / curl / wget / patch file writers.
    if (rawCmd === "dd") {
      for (const arg of args) {
        if (arg.startsWith("of=")) checkToken(arg.slice(3));
      }
      continue;
    }
    if (rawCmd === "curl") {
      for (const t of extractDownloadTargets(args, { shortOut: "o", longOut: "--output", shortRemote: "O", longRemote: "--remote-name" })) {
        checkToken(t);
      }
      continue;
    }
    if (rawCmd === "wget") {
      for (const t of extractDownloadTargets(args, { shortOut: "O", longOut: "--output-document", defaultRemote: true })) {
        checkToken(t);
      }
      continue;
    }
    if (rawCmd === "patch") {
      if (args.some((a) => PATCH_INFO_FLAGS.has(a))) continue;
      let patchDir = cwd;
      const inputFlagFiles = [];
      const positional = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if ((arg === "-d" || arg === "--directory") && args[i + 1]) {
          const d = toPosixSlashes(args[++i]);
          patchDir = path.isAbsolute(d) ? path.resolve(d) : path.resolve(patchDir, d);
        } else if (arg.startsWith("-d") && arg.length > 2) {
          const d = toPosixSlashes(arg.slice(2));
          patchDir = path.isAbsolute(d) ? path.resolve(d) : path.resolve(patchDir, d);
        } else if (arg.startsWith("--directory=")) {
          const d = toPosixSlashes(arg.slice("--directory=".length));
          patchDir = path.isAbsolute(d) ? path.resolve(d) : path.resolve(patchDir, d);
        } else if ((arg === "-i" || arg === "--input") && args[i + 1]) {
          inputFlagFiles.push(args[++i]);
        } else if (arg.startsWith("-i") && arg.length > 2) {
          inputFlagFiles.push(arg.slice(2));
        } else if (arg.startsWith("--input=")) {
          inputFlagFiles.push(arg.slice("--input=".length));
        } else if (PATCH_VALUE_FLAGS.has(arg) && args[i + 1]) {
          i++;
        } else if (!arg.startsWith("-")) {
          positional.push(arg);
        }
      }
      let sawPatchSource = false;
      let hasUnscannablePatch = false;
      for (const fileArg of inputFlagFiles) {
        sawPatchSource = true;
        if (!scanUnifiedDiffFile(fileArg, patchDir, repoRoot, matched, { fileBaseDir: cwd })) {
          hasUnscannablePatch = true;
        }
      }
      // GNU `patch [options] [origfile [patchfile]]`: positional[0] is always the target
      // `origfile` (never a patch file); positional[1+] are patch files.
      if (positional.length >= 1) {
        const targetHit = matchProtectedPath(positional[0], patchDir, repoRoot);
        if (targetHit) matched.add(targetHit);
      }
      for (const patchFileArg of positional.slice(1)) {
        sawPatchSource = true;
        if (!scanUnifiedDiffFile(patchFileArg, patchDir, repoRoot, matched, { fileBaseDir: cwd })) {
          hasUnscannablePatch = true;
        }
      }
      for (const inputPatch of inputTargets) {
        sawPatchSource = true;
        if (!scanUnifiedDiffFile(inputPatch, patchDir, repoRoot, matched, { fileBaseDir: cwd })) {
          hasUnscannablePatch = true;
        }
      }
      if ((!sawPatchSource || hasUnscannablePatch) && isInsideRepo(patchDir, repoRoot)) {
        matched.add("<repo root>");
      }
      continue;
    }

    // 10. Inline node / python / perl / pwsh write tripwire.
    if (rawCmd === "node" || rawCmd === "python" || rawCmd === "python3" || rawCmd === "perl" || rawCmd === "ruby" || rawCmd === "pwsh" || rawCmd === "powershell") {
      if (SCRIPT_WRITE_HINT.test(trimmed)) {
        for (const literal of extractScriptLiteralPaths(trimmed)) {
          checkToken(literal);
        }
      }
    }
  }

  return [...matched];
}

function extractToolInfo(stdin) {
  const toolCall = stdin && typeof stdin.toolCall === "object" && stdin.toolCall !== null ? stdin.toolCall : null;
  const toolName = String(toolCall?.name ?? stdin?.tool_name ?? stdin?.toolName ?? "");
  const rawArgs = toolCall?.args ?? stdin?.tool_input ?? stdin?.toolInput ?? {};
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  return { toolName, args, rawArgs };
}

function resolveBaseDir(stdin, policy, repoRoot) {
  if (typeof stdin?.cwd === "string" && stdin.cwd.trim()) {
    return stdin.cwd.trim();
  }
  if (Array.isArray(stdin?.workspacePaths) && typeof stdin.workspacePaths[0] === "string" && stdin.workspacePaths[0].trim()) {
    return stdin.workspacePaths[0].trim();
  }
  return policy.fallbackToRepoRoot ? repoRoot : process.cwd();
}

function findMatchedProtectedFiles(stdin, policy, repoRoot) {
  const { toolName, args, rawArgs } = extractToolInfo(stdin);
  const baseDir = resolveBaseDir(stdin, policy, repoRoot);
  const lowerTool = toolName.toLowerCase();
  const matched = new Set();

  const checkPath = (p) => {
    const hit = matchProtectedPath(p, baseDir, repoRoot);
    if (hit) matched.add(hit);
  };

  // File-editing tools across Claude, CodeBuddy, Antigravity (current + legacy), and Codex.
  if (FILE_EDIT_TOOLS.has(lowerTool)) {
    checkPath(args.file_path);
    checkPath(args.path);
    checkPath(args.Path);
    checkPath(args.TargetFile);
    checkPath(args.target_file);
    if (Array.isArray(args.edits)) {
      for (const edit of args.edits) {
        if (edit && typeof edit === "object") {
          checkPath(edit.file_path);
          checkPath(edit.path);
          checkPath(edit.Path);
        }
      }
    }
    return [...matched];
  }

  // Codex apply_patch: target paths live inside the patch body, not in file_path.
  if (lowerTool === "apply_patch") {
    const patchBody =
      typeof rawArgs === "string"
        ? rawArgs
        : typeof args.input === "string"
          ? args.input
          : typeof args.patch === "string"
            ? args.patch
            : typeof args.raw_input === "string"
              ? args.raw_input
              : "";
    for (const target of extractPatchTargets(patchBody)) {
      checkPath(target);
    }
    return [...matched];
  }

  // Shell / command execution tools.
  if (SHELL_TOOLS.has(lowerTool)) {
    const cmd =
      typeof args.command === "string"
        ? args.command
        : typeof args.CommandLine === "string"
          ? args.CommandLine
          : typeof args.cmd === "string"
            ? args.cmd
            : Array.isArray(args.cmd)
              ? args.cmd.join(" ")
              : "";
    for (const target of findProtectedTargetsInCommand(cmd, baseDir, repoRoot)) {
      matched.add(target);
    }
    return [...matched];
  }

  return [];
}

function emitJson(payload) {
  if (payload !== null && payload !== undefined) {
    process.stdout.write(JSON.stringify(payload));
  }
}

function allowAndExit(policy) {
  emitJson(policy.allowOutput ? policy.allowOutput() : null);
  process.exitCode = 0;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const host = parseHostArg(process.argv.slice(2));
  const policy = Object.hasOwn(HOST_POLICIES, host) ? HOST_POLICIES[host] : null;
  if (!policy) {
    process.stderr.write(`[doc-guard] unknown or missing --host (${host || "empty"}); skipping guard.\n`);
    process.exitCode = 0;
    return;
  }

  if (process.env.ANS_ALLOW_CORE_DOCS === "1") {
    allowAndExit(policy);
    return;
  }

  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      allowAndExit(policy);
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Fail-open on malformed JSON so the host never stalls.
      allowAndExit(policy);
      return;
    }

    const repoRoot = defaultRepoRoot();
    const matched = findMatchedProtectedFiles(parsed, policy, repoRoot);
    if (matched.length === 0) {
      allowAndExit(policy);
      return;
    }

    emitJson(policy.guardOutput(matched.join(", ")));
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`[doc-guard] internal error, failing open: ${err instanceof Error ? err.message : String(err)}\n`);
    allowAndExit(policy);
  }
}

main();
