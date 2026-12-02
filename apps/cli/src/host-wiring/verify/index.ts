// 装完验证的两层探针：进程层真起 MCP 比工具名，会话层按宿主喂录制载荷。
// 这里只产出 JournalCheck[]：不排版、不定退出码、不写 journal——失败算不算红
// 由调用方决定。
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installedProduct } from "../../build-identity.js";
import { getHost, listHostIds, type HostFileDef } from "../hosts.js";
import type { CheckLayer, JournalCheck } from "../journal.js";
import { errorText } from "../../error-text.js";
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MCP_TIMEOUT_MS,
  DEFAULT_SESSION_TIMEOUT_MS,
  defaultVerifySpawn,
  type ProbeOutcome,
  type VerifySpawn,
} from "./child.js";
import { productBin } from "./commands.js";
import { probeMcp } from "./mcp.js";
import { SESSION_PAYLOADS, type SessionHost } from "./payloads.js";
import { probeSession } from "./session.js";

export type { JournalCheck };

export interface VerifyIo {
  /** 测试注入；不传就是真的 spawn。 */
  spawn?: VerifySpawn;
  /** 两层共用的覆盖值；不传时进程层 60 秒、会话层 5 秒。 */
  timeoutMs?: number;
  /** SIGTERM 到 SIGKILL 之间的宽限。 */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 当前产品根；不传用本进程所在安装的包根。 */
  productRoot?: string;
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

/** 探针目录的祖先里有没有 .git / .ans/config.toml；有就换个 base，别让
 *  TMPDIR 恰好落在用户仓库里时把探针解析成一个真项目。 */
function hasProjectAncestor(dir: string): boolean {
  let current = dir;
  for (;;) {
    if (existsSync(join(current, ".git")) || existsSync(join(current, ".ans", "config.toml"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * 探针跑在一个用完就删的中性目录里，不拿用户当前项目当探针现场：
 * MCP 启动时不会去搬用户项目里的旧目录，会话层的「没有项目身份」也不会
 * 随用户盘上的 .ans / 服务状态飘。
 */
function makeProbeCwd(): { cwd: string; cleanup: () => void } {
  const make = (base: string) => {
    const dir = mkdtempSync(join(base, "ans-verify-"));
    return {
      cwd: dir,
      cleanup: () => {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不挡结论 */ }
      },
    };
  };
  for (const base of [tmpdir(), homedir(), process.cwd()]) {
    try {
      const candidate = make(base);
      if (!hasProjectAncestor(candidate.cwd)) return candidate;
      candidate.cleanup();
    } catch {
      // 换下一个 base。
    }
  }
  try {
    return make(tmpdir());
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
  const mcpTimeoutMs = io.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const sessionTimeoutMs = io.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
  const killGraceMs = io.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const probeCwd = makeProbeCwd();
  const cwd = probeCwd.cwd;
  // 探针起的是真 ans-mcp / hook；默认把 HOME/USERPROFILE 指到临时目录，别往
  // 用户的 ~/.ans 里登记进程或建库。调用方显式给 env 时按调用方的来。
  const env = io.env ?? (() => {
    const home = join(cwd, "home");
    try { mkdirSync(home, { recursive: true }); } catch { /* 起不来会由探针报 */ }
    return { ...process.env, HOME: home, USERPROFILE: home };
  })();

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
          timeoutMs: mcpTimeoutMs,
          killGraceMs,
        })));
        continue;
      }

      // 能走到这里的宿主一定在 SESSION_PAYLOADS：SESSION_HOSTS == listHostIds()
      // 由测试钉住，真漏了先红测试，不再留一条永远走不到的分支。
      const payload = SESSION_PAYLOADS[host as SessionHost];
      const bin = productBin(productRoot, def.hookCommand);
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
        timeoutMs: sessionTimeoutMs,
        killGraceMs,
      })));
    }
    return checks;
  } finally {
    probeCwd.cleanup();
  }
}
