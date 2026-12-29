// Shared MCP daemon neutral working directory (#1123).
//
// Design: the shared daemon serves every project in the account, so it must
// not run in whichever checkout launched it. `~/.ans/mcp-neutral` is created
// owner-only at startup and becomes process.cwd(), so both
// `listPreferences(process.cwd())` and project-scoped config resolve against a
// neutral directory instead of the launching shell's project.
import { chmodSync, mkdirSync } from "node:fs";
import { ansMcpNeutralDir } from "./ans-paths.js";
import { ensureUserRootProtected } from "./user-root-permissions.js";

/** Create `~/.ans/mcp-neutral` owner-only (0700 / owner-only ACL) and return it. */
export function ensureMcpNeutralDir(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => {},
): string {
  const dir = ansMcpNeutralDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    // `~/.ans` carries the owner-only inheritable DACL; the child inherits it.
    try { ensureUserRootProtected(env); } catch { /* best effort; the daemon still needs its cwd */ }
  } else {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      warn("[warn] " + dir + " 没能收紧权限（" + (error instanceof Error ? error.message : String(error)) + "）\n");
    }
  }
  return dir;
}
