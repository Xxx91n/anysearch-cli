// 装完验证的两层探针：进程层真起 MCP 比工具名，会话层按宿主喂录制载荷。
// 这里只产出 JournalCheck[]：不排版、不定退出码、不写 journal——失败算不算红
// 由调用方决定。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedProduct } from "../../build-identity.js";
import { getHost, listHostIds, type HostFileDef } from "../hosts.js";
import type { CheckLayer, JournalCheck } from "../journal.js";
import { errorText } from "../../error-text.js";
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  defaultVerifySpawn,
  type ProbeOutcome,
  type VerifySpawn,
} from "./child.js";
import { productBin } from "./commands.js";
import { probeMcp } from "./mcp.js";
import { SESSION_HOSTS, SESSION_PAYLOADS, type SessionHost, type SessionPayload } from "./payloads.js";
import { probeSession } from "./session.js";

export type { JournalCheck };

export interface VerifyIo {
  /** 测试注入；不传就是真的 spawn。 */
  spawn?: VerifySpawn;
  /** 默认 5 秒，与写进宿主配置的 hook timeout 同值。 */
  timeoutMs?: number;
  /** SIGTERM 到 SIGKILL 之间的宽限。 */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 当前产品根；不传用本进程所在安装的包根。 */
  productRoot?: string;
}

function sessionPayloadFor(host: string): SessionPayload | undefined {
  return (SESSION_HOSTS as readonly string[]).includes(host)
    ? SESSION_PAYLOADS[host as SessionHost]
    : undefined;
}

async function timed(layer: CheckLayer, run: () => Promise<ProbeOutcome>): Promise<JournalCheck> {
  const started = Date.now();
  try {
    const outcome = await run();
    const check: JournalCheck = {
      layer,
      state: outcome.state,
      detail: outcome.detail,
      ms: Math.max(0, Date.now() - started),
    };
    if (outcome.provenance) check.provenance = outcome.provenance;
    return check;
  } catch (error) {
    return {
      layer,
      state: "failed",
      detail: `探针抛错：${errorText(error)}`,
      ms: Math.max(0, Date.now() - started),
    };
  }
}

/**
 * 探针跑在一个用完就删的中性目录里，不拿用户当前项目当探针现场：
 * MCP 启动时不会去搬用户项目里的旧目录，会话层的「没有项目身份」也不会
 * 随用户盘上的 .ans / 服务状态飘。
 */
function makeProbeCwd(): { cwd: string; cleanup: () => void } {
  try {
    const dir = mkdtempSync(join(tmpdir(), "ans-verify-"));
    return {
      cwd: dir,
      cleanup: () => {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不挡结论 */ }
      },
    };
  } catch {
    return { cwd: tmpdir(), cleanup: () => {} };
  }
}

/**
 * 验一个宿主在本 scope 的接线。没写过任何文件的 scope / 不在册的宿主直接返回
 * 空数组：没有可验的东西，就不该编一条 ok。
 */
export async function verifyHost(
  host: string,
  scope: HostFileDef["scope"],
  layers: readonly CheckLayer[],
  io: VerifyIo = {},
): Promise<JournalCheck[]> {
  if (layers.length === 0) return [];
  const def = listHostIds().includes(host) ? getHost(host) : undefined;
  if (!def || !def.files.some((file) => file.scope === scope)) return [];

  const productRoot = io.productRoot ?? installedProduct().packageRoot;
  const spawn = io.spawn ?? defaultVerifySpawn;
  const timeoutMs = io.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const killGraceMs = io.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const env = io.env ?? process.env;
  const probeCwd = makeProbeCwd();
  const cwd = probeCwd.cwd;

  try {
    const checks: JournalCheck[] = [];
    for (const layer of layers) {
      if (layer === "process") {
        const mcp = productBin(productRoot, "ans-mcp");
        if (!mcp.ok) {
          checks.push({ layer: "process", state: "failed", detail: mcp.detail, ms: 0 });
          continue;
        }
        checks.push(await timed("process", () => probeMcp({
          spawn,
          mcpBin: mcp.path,
          cwd,
          env,
          timeoutMs,
          killGraceMs,
        })));
        continue;
      }

      const payload = sessionPayloadFor(host);
      if (!payload) {
        // 以后加宿主忘了配载荷，红的是探针，不是用户。
        checks.push({
          layer: "session",
          state: "failed",
          detail: `没有 ${host} 的录制载荷`,
          ms: 0,
        });
        continue;
      }
      const bin = productBin(productRoot, `ans-hook-${payload.host}`);
      if (!bin.ok) {
        checks.push({ layer: "session", state: "failed", detail: bin.detail, ms: 0 });
        continue;
      }
      checks.push(await timed("session", () => probeSession({
        payload,
        spawn,
        bin: bin.path,
        cwd,
        env,
        timeoutMs,
        killGraceMs,
      })));
    }
    return checks;
  } finally {
    probeCwd?.cleanup();
  }
}
