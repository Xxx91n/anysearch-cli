// Bridge stdout must carry JSON-RPC frames only.
// Raw source is scanned so comment stripping cannot hide a write.
import fs from "node:fs";
import path from "node:path";

const SOURCE_EXTS = /\.(ts|mts|cts|js|mjs|cjs)$/;
const FRAME_WRITE = /process\.stdout\.write\s*\(\s*JSON\.stringify\([A-Za-z_$][\w$]*\)\s*\+\s*["'`]\\n["'`](?:\s*,\s*[A-Za-z_$][\w$]*)?\s*\)/g;
const FORBIDDEN = [
  [/\bconsole\s*\.[A-Za-z_$][\w$]*/g, "console write"],
  [/\bwriteSync\s*\(/g, "direct fd write"],
  [/\bprocess\s*\[\s*["']stdout["']\s*\]/g, "indirect stdout access"],
  [/\bprocess\s*\.\s*stdout\b(?!\s*\.\s*(?:write|on|once|writableLength)\b)/g, "unexpected stdout reference"],
  [/\b(?:const|let|var)\s*\{[^}]*\bstdout\b[^}]*\}\s*=\s*process\b/g, "destructured stdout"],
];

export function checkBridgeStdoutTree(root, bridgeDir = "apps/mcp/src/bridge") {
  const bridgeAbs = path.join(root, bridgeDir);
  if (!fs.existsSync(bridgeAbs)) {
    return { violations: [`${bridgeDir} missing: the bridge owns the only stdout writer`], writeSites: 0 };
  }
  if (!fs.statSync(bridgeAbs).isDirectory()) {
    return { violations: [`${bridgeDir} must be a directory containing the bridge's stdout writer`], writeSites: 0 };
  }
  const files = [];
  const stack = [bridgeAbs];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(file);
      else if (SOURCE_EXTS.test(entry.name)) files.push(file);
    }
  }
  const violations = [];
  let writeSites = 0;
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const src = fs.readFileSync(file, "utf8");
    for (const [pattern, label] of FORBIDDEN) {
      for (const match of src.matchAll(pattern)) {
        violations.push(`${rel} — ${label}: ${match[0].trim()}`);
      }
    }
    const allWriteCalls = [...src.matchAll(/process\.stdout\.write\s*\(/g)].length;
    const allowedWrites = [...src.matchAll(FRAME_WRITE)].length;
    writeSites += allowedWrites;
    if (allWriteCalls !== allowedWrites) {
      violations.push(`${rel} — stdout write is not a JSON-RPC frame`);
    }
  }
  if (writeSites === 0 && violations.length === 0) {
    violations.push(`${bridgeDir} has no stdout write site; the bridge must forward frames`);
  }
  return { violations, writeSites };
}
