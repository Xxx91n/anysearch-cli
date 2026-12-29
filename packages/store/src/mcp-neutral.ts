// 共享 daemon 服务所有项目，不该待在启动它的目录里；启动前把 ~/.ans/mcp-neutral 设成 cwd，权限收紧失败就别启动。
import { chmodSync, mkdirSync } from "node:fs";
import { ansMcpNeutralDir } from "./ans-paths.js";
import { applyOwnerOnly, currentUserSid, errorText, verifyOwnerOnly } from "./file-protection.js";
import { ensureUserRootProtected } from "./user-root-permissions.js";

/** Create `~/.ans/mcp-neutral` owner-only (0700 / owner-only ACL) and return it. */
export function ensureMcpNeutralDir(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => process.stderr.write(message),
): string {
  const dir = ansMcpNeutralDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      const subject = currentUserSid();
      // ~/.ans carries the owner-only inheritable DACL; verify the child got it.
      ensureUserRootProtected(env, warn);
      let verified = verifyOwnerOnly(dir, subject, { allowInherited: true }, "win32");
      if (!verified.ok) {
        applyOwnerOnly(dir, "directory", "win32");
        verified = verifyOwnerOnly(dir, subject, { allowInherited: true }, "win32");
      }
      if (!verified.ok) throw new Error(verified.reason);
    } catch (error) {
      throw new Error("cannot protect " + dir + ": " + errorText(error));
    }
  } else {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      throw new Error("cannot protect " + dir + ": " + errorText(error));
    }
  }
  return dir;
}
