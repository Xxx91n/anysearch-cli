// Design: daemon 服务所有项目，启动后 cwd 换成 ~/.ans/mcp-neutral —
// 目录没设成 0700/owner-only 就直接报启动失败。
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
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error("cannot protect " + dir + ": " + errorText(error));
  }
  if (process.platform === "win32") {
    try {
      const subject = currentUserSid();
      const root = ensureUserRootProtected(env, warn);
      const rootNote = root.ok ? "" : "; user root: " + (root.reason ?? "unknown");
      // ~/.ans 带可继承的 owner-only DACL，校验中性目录是否继承到了。
      let verified = verifyOwnerOnly(dir, subject, { allowInherited: true }, "win32");
      if (!verified.ok) {
        const applied = applyOwnerOnly(dir, "directory", "win32");
        if (!applied.ok) throw new Error(applied.reason + rootNote);
        verified = verifyOwnerOnly(dir, subject, { allowInherited: true }, "win32");
      }
      if (!verified.ok) throw new Error(verified.reason + rootNote);
    } catch (error) {
      throw new Error("cannot protect " + dir + ": " + errorText(error));
    }
  } else {
    try {
      chmodSync(dir, 0o700);
      const verified = verifyOwnerOnly(dir, "", {}, "posix");
      if (!verified.ok) throw new Error(verified.reason);
    } catch (error) {
      throw new Error("cannot protect " + dir + ": " + errorText(error));
    }
  }
  return dir;
}
