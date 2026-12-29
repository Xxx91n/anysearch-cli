// Shared MCP daemon neutral working directory.
//
// Design: the daemon serves every project in the account, so it runs in
// ~/.ans/mcp-neutral instead of whichever checkout launched it. The directory
// is created owner-only before it becomes the process cwd; a permission
// failure stops startup rather than running from a readable directory.
import { chmodSync, mkdirSync } from "node:fs";
import { ansMcpNeutralDir } from "./ans-paths.js";
import { applyOwnerOnly } from "./file-protection.js";
import { ensureUserRootProtected } from "./user-root-permissions.js";

/** Create `~/.ans/mcp-neutral` owner-only (0700 / owner-only ACL) and return it. */
export function ensureMcpNeutralDir(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => process.stderr.write(message),
): string {
  const dir = ansMcpNeutralDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    // ~/.ans carries the owner-only inheritable DACL; the child inherits it.
    // If the root pass could not tighten it, protect the child directly.
    const root = ensureUserRootProtected(env, warn);
    if (!root.ok) {
      const applied = applyOwnerOnly(dir, "directory", "win32");
      if (!applied.ok) throw new Error("cannot protect " + dir + ": " + applied.reason);
    }
  } else {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      throw new Error(
        "cannot protect " + dir + ": " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return dir;
}
