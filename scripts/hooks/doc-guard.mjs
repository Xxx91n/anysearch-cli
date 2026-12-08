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
// Design:
//   1. Native ask / force_ask (Codex -> deny): hosts that support interactive
//      confirmation ask the human before touching core docs (Antigravity uses
//      `force_ask` so users cannot accidentally click "always allow"; Claude
//      Code and CodeBuddy use `ask`). Codex silently allows `ask`, so it falls
//      back to `deny` with an `ANS_ALLOW_CORE_DOCS=1` hint.
//   2. Lives in `scripts/hooks/`, never in `apps/plugin/`: this guard is a
//      contributor-only repo tool, strictly separated from shipped npm packages
//      so it never leaks into external users' projects (#768, #949).
//   3. Repo-local configs only: only `.agents/hooks.json` and
//      `.claude/settings.json` are committed in this repo; user global host
//      configs (`~/.claude/`, `~/.gemini/`, `~/.codex/`, `~/.codebuddy/`) are
//      never modified.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VALID_HOSTS = new Set(["antigravity", "claude", "codebuddy", "codex"]);

const PROTECTED_FILES = new Map(
  [
    "README.md",
    "README.zh-CN.md",
    "AGENTS.md",
    "GLOSSARY.md",
    "scripts/hooks/doc-guard.mjs",
    ".claude/settings.json",
    ".agents/hooks.json",
    ".codebuddy/settings.json",
    ".codex/hooks.json",
  ].map((rel) => [rel.toLowerCase(), rel]),
);

const SHELL_TOOLS = new Set([
  "bash",
  "run_command",
  "shell",
  "shell_command",
  "exec_command",
  "local_shell",
]);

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
    return realpathBestEffort(process.env.DOC_GUARD_ROOT);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return realpathBestEffort(path.resolve(here, "..", ".."));
}

function normalizeRelativeToRoot(rawPath, baseDir, repoRoot) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;

  // Normalize Windows backslashes so Windows-style relative paths work even
  // when unit tests run on Linux CI.
  const slashNorm = toPosixSlashes(trimmed);

  // Handle cross-platform Windows absolute paths when running on POSIX tests.
  if (process.platform !== "win32" && isWindowsDrivePath(slashNorm)) {
    const normRoot = toPosixSlashes(repoRoot).replace(/\/+$/, "");
    if (slashNorm.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) {
      return slashNorm.slice(normRoot.length + 1);
    }
    return null;
  }

  const candidate = path.isAbsolute(slashNorm)
    ? slashNorm
    : path.resolve(baseDir, slashNorm);

  const realCandidate = realpathBestEffort(candidate);
  const rel = path.relative(repoRoot, realCandidate);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return toPosixSlashes(rel).replace(/^\.\//, "");
}

function matchProtectedPath(rawPath, baseDir, repoRoot) {
  const rel = normalizeRelativeToRoot(rawPath, baseDir, repoRoot);
  if (!rel) return null;
  return PROTECTED_FILES.get(rel.toLowerCase()) ?? null;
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

function tokenizeSimple(segment) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function splitShellSegments(command) {
  const segments = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && (quote === "'" || command[i - 1] !== "\\")) {
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === "|") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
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

function findProtectedTargetsInCommand(command, initialCwd, repoRoot) {
  if (typeof command !== "string" || !command.trim()) return [];
  const matched = new Set();
  let cwd = initialCwd;

  const checkToken = (token) => {
    const hit = matchProtectedPath(token, cwd, repoRoot);
    if (hit) matched.add(hit);
  };

  for (const segment of splitShellSegments(command)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    // 1. Track simple `cd <dir>` so later segments resolve relative paths accurately.
    const cdMatch = /^(?:cd|Set-Location)\s+(?:-[A-Za-z]+\s+)*("[^"]+"|'[^']+'|\S+)\s*$/i.exec(trimmed);
    if (cdMatch) {
      const nextDir = cdMatch[1].replace(/^["']|["']$/g, "");
      if (nextDir && nextDir !== "-") {
        cwd = path.isAbsolute(toPosixSlashes(nextDir))
          ? path.resolve(toPosixSlashes(nextDir))
          : path.resolve(cwd, toPosixSlashes(nextDir));
      }
      continue;
    }

    // 2. Shell output redirections: >, >>, 1>, 2>, &>, >|
    const redirRe = /(?:^|[\s;|&])(?:\d*&?)>>?\|?\s*("[^"]+"|'[^']+'|[^\s;|&]+)/g;
    let redirMatch;
    while ((redirMatch = redirRe.exec(trimmed)) !== null) {
      const target = redirMatch[1];
      if (!target.startsWith("&")) checkToken(target);
    }

    // Strip redirections before inspecting the command verb and positional args.
    const withoutRedir = trimmed.replace(/(?:^|[\s])(?:\d*&?)>>?\|?\s*(?:"[^"]+"|'[^']+'|[^\s;|&]+)/g, " ");
    const tokens = tokenizeSimple(withoutRedir);
    if (tokens.length === 0) continue;

    // Skip leading env assignments (FOO=bar cmd ...).
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    if (idx >= tokens.length) continue;

    const rawCmd = path.basename(toPosixSlashes(tokens[idx])).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
    const args = tokens.slice(idx + 1);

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

    // 5. cp / mv / install: destination is the last non-option arg (or -t <dir>).
    if (rawCmd === "cp" || rawCmd === "mv" || rawCmd === "install" || rawCmd === "copy-item" || rawCmd === "move-item") {
      const positional = args.filter((a) => !a.startsWith("-"));
      if (positional.length >= 2) {
        const dest = positional[positional.length - 1];
        checkToken(dest);
        // If moving a protected file away, that also modifies/removes it.
        if (rawCmd === "mv" || rawCmd === "move-item") {
          for (const src of positional.slice(0, -1)) checkToken(src);
        }
        // If copying/moving into repo root `.`, check `<dest>/<basename(src)>`.
        for (const src of positional.slice(0, -1)) {
          checkToken(path.join(dest, path.basename(toPosixSlashes(src))));
        }
      }
      continue;
    }

    // 6. Destructive file commands: rm / unlink / truncate / del / Remove-Item
    if (rawCmd === "rm" || rawCmd === "unlink" || rawCmd === "truncate" || rawCmd === "del" || rawCmd === "erase" || rawCmd === "remove-item") {
      for (const arg of args) {
        if (!arg.startsWith("-")) checkToken(arg);
      }
      continue;
    }

    // 7. PowerShell file writers: Set-Content / Add-Content / Out-File
    if (rawCmd === "set-content" || rawCmd === "add-content" || rawCmd === "out-file") {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (/^-(?:path|literalpath|filepath)$/i.test(arg) && args[i + 1]) {
          checkToken(args[i + 1]);
          i++;
        } else if (!arg.startsWith("-")) {
          checkToken(arg);
        }
      }
      continue;
    }

    // 8. Inline node / python / perl / pwsh write tripwire.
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

function resolveBaseDir(stdin, host, repoRoot) {
  if (typeof stdin?.cwd === "string" && stdin.cwd.trim()) {
    return stdin.cwd.trim();
  }
  if (Array.isArray(stdin?.workspacePaths) && typeof stdin.workspacePaths[0] === "string" && stdin.workspacePaths[0].trim()) {
    return stdin.workspacePaths[0].trim();
  }
  // Antigravity runs project hooks with cwd set to `.agents/`; fall back to
  // repoRoot rather than `.agents/` when stdin omits workspacePaths/cwd.
  if (host === "antigravity") {
    return repoRoot;
  }
  return process.cwd();
}

function findMatchedProtectedFiles(stdin, host, repoRoot) {
  const { toolName, args, rawArgs } = extractToolInfo(stdin);
  const baseDir = resolveBaseDir(stdin, host, repoRoot);
  const lowerTool = toolName.toLowerCase();
  const matched = new Set();

  const checkPath = (p) => {
    const hit = matchProtectedPath(p, baseDir, repoRoot);
    if (hit) matched.add(hit);
  };

  // File-editing tools across Claude, CodeBuddy, Antigravity (current + legacy), and Codex.
  if (
    lowerTool === "edit" ||
    lowerTool === "write" ||
    lowerTool === "multiedit" ||
    lowerTool === "write_file" ||
    lowerTool === "edit_file" ||
    lowerTool === "write_to_file" ||
    lowerTool === "replace_file_content" ||
    lowerTool === "multi_replace_file_content"
  ) {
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

function emitAllow(host) {
  if (host === "antigravity") {
    // Antigravity treats empty `{}` on PreToolUse as DENY; always emit explicit allow.
    process.stdout.write(JSON.stringify({ decision: "allow" }));
  }
}

function emitGuardDecision(host, files) {
  const fileList = files.join(", ");
  if (host === "antigravity") {
    process.stdout.write(
      JSON.stringify({
        decision: "force_ask",
        reason: `Protected core repo file (${fileList}). Confirm this task really needs to edit it, or set ANS_ALLOW_CORE_DOCS=1.`,
      }),
    );
    return;
  }
  if (host === "claude") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: `Protected core repo file (${fileList}). Confirm this task really needs to edit it, or set ANS_ALLOW_CORE_DOCS=1.`,
        },
      }),
    );
    return;
  }
  if (host === "codebuddy") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          permissionDecision: "ask",
          permissionDecisionReason: `Protected core repo file (${fileList}). Confirm this task really needs to edit it, or set ANS_ALLOW_CORE_DOCS=1.`,
        },
      }),
    );
    return;
  }
  if (host === "codex") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Protected core repo file (${fileList}). Codex does not support interactive ask prompts; set ANS_ALLOW_CORE_DOCS=1 if this edit is intentional.`,
        },
      }),
    );
  }
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk;
  }
  return text;
}

async function main() {
  const host = parseHostArg(process.argv.slice(2));
  if (!VALID_HOSTS.has(host)) {
    process.exitCode = 0;
    return;
  }

  if (process.env.ANS_ALLOW_CORE_DOCS === "1") {
    emitAllow(host);
    process.exitCode = 0;
    return;
  }

  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      emitAllow(host);
      process.exitCode = 0;
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Fail-open on malformed JSON so the host never stalls.
      emitAllow(host);
      process.exitCode = 0;
      return;
    }

    const repoRoot = defaultRepoRoot();
    const matched = findMatchedProtectedFiles(parsed, host, repoRoot);
    if (matched.length === 0) {
      emitAllow(host);
      process.exitCode = 0;
      return;
    }

    emitGuardDecision(host, matched);
    process.exitCode = 0;
  } catch {
    emitAllow(host);
    process.exitCode = 0;
  }
}

main();
