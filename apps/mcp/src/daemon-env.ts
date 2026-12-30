// Daemon path-env anchoring, split out so the thin bridge can anchor the env it
// hands the spawned daemon without loading the daemon's engine/HTTP modules.
import { isAbsolute, resolve } from "node:path";

const DAEMON_PATH_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "ANS_DB_PATH",
  "ANS_DOMAINS_DIR",
  "ANS_PI_SESSION_DIR",
  "ANS_MODEL_CACHE",
  "ANS_MCP_SERVER_REGISTRY",
  "ANS_SERVER_REGISTRY",
  "ANS_PROJECT_DB",
  "ANS_ATTRIBUTION_GOLD_REVISION_ROOT",
] as const;

// Design: 切到 ~/.ans/mcp-neutral 前，先把相对路径 env 按启动目录转成绝对路径 —
// 相对 HOME/USERPROFILE 也跟着启动目录走，用户根不会漂到中性目录里；:memory: 保持内存库（进程记录和引擎各用各的）。
export function anchorDaemonPathEnv(
  env: NodeJS.ProcessEnv = process.env,
  base: string = process.cwd(),
): void {
  for (const key of DAEMON_PATH_ENV_KEYS) {
    const raw = env[key];
    if (raw === undefined) continue;
    const value = raw.trim();
    if (raw !== value) env[key] = value;
    if (!value || isAbsolute(value)) continue;
    if ((key === "ANS_DB_PATH" || key === "ANS_PROJECT_DB") && value === ":memory:") continue;
    env[key] = resolve(base, value);
  }
}
