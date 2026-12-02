// 装完验证的两层探针：进程层真起 MCP 比工具名，会话层按宿主喂录制载荷。
// 这里只产出 JournalCheck[]：不排版、不定退出码、不写 journal——接进 connect /
// status 的那一层（#810）负责决定失败算不算红。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHost } from "../hosts.js";
import type { JournalCheck } from "../journal.js";
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  defaultVerifySpawn,
  errorMessage,
  type VerifySpawn,
} from "./child.js";
import { findProductRoot, productBin } from "./commands.js";
import { probeMcp } from "./mcp.js";
import { SESSION_PAYLOADS } from "./payloads.js";
import { probeSession } from "./session.js";
import type { ProbeOutcome, VerifyLayer, VerifyScope } from "./types.js";

export type { JournalCheck, VerifyLayer, VerifyScope };

export interface VerifyIo {
  /** 测试注入；不传就是真的 spawn。 */
  spawn?: VerifySpawn;
  /** 默认 5 秒，与写进宿主配置的 hook timeout 同值。 */
  timeoutMs?: number;
  /** SIGTERM 到 SIGKILL 之间的宽限。 */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 固定探针目录；不传给会话层一个用完就删的中性临时目录。 */
  cwd?: string;
  /** 当前产品根；不传从本模块位置向上找。 */
  productRoot?: string;
}

async function timed(layer: VerifyLayer, run: () => Promise<ProbeOutcome>): Promise<JournalCheck> {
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
      detail: `探针抛错：${errorMessage(error)}`,
      ms: Math.max(0, Date.now() - started),
    };
  }
}

/**
 * 会话层喂的是录制载荷，不是用户当前项目；一个用完就删的中性目录让
 * 「没有项目身份」这件事是稳定的，不随用户盘上的 .ans / 服务状态飘。
 */
function makeProbeCwd(fixed?: string): { cwd: string; cleanup: () => void } {
  if (fixed) return { cwd: fixed, cleanup: () => {} };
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
  scope: VerifyScope,
  layers: readonly VerifyLayer[],
  io: VerifyIo = {},
): Promise<JournalCheck[]> {
  const def = getHost(host);
  if (!def || !def.files.some((file) => file.scope === scope)) return [];

  const productRoot = io.productRoot ?? findProductRoot();
  const spawn = io.spawn ?? defaultVerifySpawn;
  const timeoutMs = io.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const killGraceMs = io.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const env = io.env ?? process.env;
  const wantsSession = layers.includes("session");
  const probeCwd = wantsSession ? makeProbeCwd(io.cwd) : null;
  const processCwd = io.cwd ?? process.cwd();

  try {
    const checks: JournalCheck[] = [];
    for (const layer of layers) {
      if (layer === "process") {
        checks.push(await timed("process", () => probeMcp({
          spawn,
          mcpBin: productRoot ? productBin(productRoot, "ans-mcp.cjs") : undefined,
          cwd: processCwd,
          env,
          timeoutMs,
          killGraceMs,
        })));
        continue;
      }

      const payload = SESSION_PAYLOADS[host];
      if (!payload) continue;
      const bin = productRoot ? productBin(productRoot, payload.bin) : undefined;
      checks.push(await timed("session", () => {
        if (!bin) {
          return Promise.resolve({
            state: "failed" as const,
            detail: "找不到当前产品根，没法喂 hook bin",
          });
        }
        return probeSession({
          payload,
          spawn,
          bin,
          cwd: probeCwd?.cwd ?? processCwd,
          env,
          timeoutMs,
          killGraceMs,
        });
      }));
    }
    return checks;
  } finally {
    probeCwd?.cleanup();
  }
}
