// Generate the capability prose from src/capabilities.ts: the ## Tools and
// ## Decision tree sections of skills/ans/SKILL.md, and the ## Capabilities
// section of AGENTS.md.
//
// Run it through tsx: `pnpm -C apps/plugin gen:capability-docs`. The drift test
// runs the same script into a temp directory and compares every written file
// with HEAD, so a hand edit is caught after it is committed.
//
// ANS_GEN_OUT overrides the write root (the drift test uses it); reads always
// come from this package, so the generator can write a clean copy elsewhere
// without touching the source tree.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPABILITIES,
  renderSkillTools,
  renderSkillDecisionTree,
  renderAgentsCapabilities,
} from "../src/capabilities.ts";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_ROOT = process.env.ANS_GEN_OUT || PLUGIN_ROOT;

/** Replace the body under one `## <heading>` and stop at the next `## ` heading. */
function replaceSection(text, heading, body) {
  const marker = "## " + heading + "\n";
  const start = text.indexOf(marker);
  if (start < 0) throw new Error("no '## " + heading + "' section to generate");
  const bodyStart = start + marker.length;
  const next = text.indexOf("\n## ", bodyStart);
  const end = next < 0 ? text.length : next;
  return text.slice(0, bodyStart) + "\n" + body + "\n" + text.slice(end);
}

const edits = [
  [
    "skills/ans/SKILL.md",
    (text) =>
      replaceSection(
        replaceSection(text, "Tools", renderSkillTools(CAPABILITIES)),
        "Decision tree",
        renderSkillDecisionTree(CAPABILITIES),
      ),
  ],
  ["AGENTS.md", (text) => replaceSection(text, "Capabilities", renderAgentsCapabilities(CAPABILITIES))],
];

for (const [rel, edit] of edits) {
  const source = readFileSync(join(PLUGIN_ROOT, rel), "utf8");
  const target = join(OUT_ROOT, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, edit(source), "utf8");
  console.log("wrote " + rel);
}
