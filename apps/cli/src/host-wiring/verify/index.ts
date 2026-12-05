// 装完验证的两层探针：进程层真起 MCP 比工具名，会话层按宿主喂录制载荷。
// 这里产出各层结论 + 整次探测的环境限制：不排版、不定退出码、不写 journal——
// 失败算不算红由调用方决定。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectContext } from "@anysearch-cli/store";
import { installedProduct } from "../../build-identity.js";
import { getHost, hookCommandFor, listHostIds, type HostFileDef } from "../hosts.js";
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

/** 一次探测的结论 + 整次探测的环境限制（限制不归某一层）。 */
export interface VerifyHostResult {
  checks: JournalCheck[];
  limitation?: string;
  /** 这次一层都没跑的原因；调用方只负责打印，不再自己按 tier 猜。 */
  skipped?: string;
}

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
  /** 测试注入探针目录候选；不传用 tmpdir / home。 */
  probeBases?: readonly string[];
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

/** 探针子进程的隔离环境：HOME 指到探针目录，所有 ANS_* 一把摘掉。 */
function isolatedEnv(cwd: string): NodeJS.ProcessEnv {
  const home = join(cwd, "home");
  try { mkdirSync(home, { recursive: true }); } catch { /* 起不来会由探针报 */ }
  const isolated: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^ANS_/.test(key)) isolated[key] = value;
  }
  isolated.HOME = home;
  isolated.USERPROFILE = home;
  return isolated;
}

/**
 * 探针跑在一个用完就删的中性目录里，不拿用户当前项目当探针现场：
 * MCP 启动时不会去搬用户项目里的旧目录，会话层的「没有项目身份」也不会
 * 随用户盘上的 .ans / 服务状态飘。
 *
 * base 先试系统 tmp，再试 home；process.cwd() 不进候选——那本来就是用户的
 * 项目目录，在里面 mkdir 再删会被文件监听/构建/备份抓到。祖先里已经有
 * .git / .ans/config.toml 的候选也跳过，免得 TMPDIR 恰好落在仓库里。
 * 这里的 env 只用来认「用户根」，子进程的 HOME 由 verifyHost 另外隔离。
 */
export function makeProbeCwd(
  bases: readonly string[] = [tmpdir(), homedir()],
  explicitEnv?: NodeJS.ProcessEnv,
): {
  cwd: string;
  cleanup: () => void;
  /** 所有候选都在项目里：探针结论可能受项目身份影响，调用方要把这句话带给用户。 */
  limitation?: string;
} {
  const make = (base: string) => {
    const dir = mkdtempSync(join(base, "ans-verify-"));
    return {
      cwd: dir,
      cleanup: () => {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不挡结论 */ }
      },
    };
  };
  for (const base of bases) {
    try {
      const candidate = make(base);
      // 判项目身份要用真实的 home：隔离只对子进程生效。若把 HOME 换成候选目录，
      // 用户根下的 .ans/config.toml 会被当成项目标记，TMPDIR 在 home 下时全判脏。
      if (!resolveProjectContext(candidate.cwd, explicitEnv ?? process.env).root) return candidate;
      candidate.cleanup();
    } catch {
      // 换下一个 base。
    }
  }
  try {
    return {
      ...make(bases[0] ?? tmpdir()),
      limitation: "探针目录的祖先里有 .git 或 .ans/config.toml，判定可能受项目身份影响",
    };
  } catch {
    return { cwd: tmpdir(), cleanup: () => {}, limitation: "临时探针目录建不出来，判定可能受当前目录影响" };
  }
}

/**
 * 验一个宿主在本 scope 的接线，返回各层结论和整次探测的环境限制（限制只一份，
 * 不归某一层）。没写过任何文件的 scope / 不在册的宿主返回空结论：没有可验的
 * 东西，就不该编一条 ok。
 */
export async function verifyHost(
  host: string,
  scope: HostFileDef["scope"],
  layers: readonly CheckLayer[],
  io: VerifyIo = {},
): Promise<VerifyHostResult> {
  if (layers.length === 0) return { checks: [] };
  const def = listHostIds().includes(host) ? getHost(host) : undefined;
  if (!def || !def.files.some((file) => file.scope === scope)) return { checks: [] };
  // instruction 宿主只有规则档：没有 MCP、也没有钩子，哪一层探测都没有可验的东西。
  // 前提是 hostRegistryProblem 保证它恰好一份 markdown 规则档；否则坏配置会被整段跳过。
  // 没跑的层不写 check（不写 ok 也不写 failed），原因带回去让调用方说清。
  if (def.tier === "instruction") {
    return { checks: [], skipped: "instruction 宿主只有规则档，没有 MCP / 会话层" };
  }

  const productRoot = io.productRoot ?? installedProduct().packageRoot;
  const spawn = io.spawn ?? defaultVerifySpawn;
  const mcpTimeoutMs = io.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const sessionTimeoutMs = io.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
  const killGraceMs = io.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const probeCwd = makeProbeCwd(io.probeBases, io.env);
  const cwd = probeCwd.cwd;
  // 探针起的是真 ans-mcp / hook；默认把 HOME/USERPROFILE 指到临时目录，别往
  // 用户的 ~/.ans 里登记进程或建库。调用方显式给 env 时按调用方的来。
  const env = io.env ?? isolatedEnv(cwd);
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

      // SESSION_PAYLOADS 覆盖全部 wired 宿主（测试钉住 SESSION_HOSTS == wired 宿主）；
      // instruction 宿主上面已经整段返回。真漏了先红测试，不再留一条永远走不到的分支。
      const payload = SESSION_PAYLOADS[host as SessionHost];
      const hookCommand = hookCommandFor(host);
      if (!hookCommand) {
        checks.push({ layer: "session", state: "failed", detail: `${host} 没有注册 hook 命令`, ms: 0 });
        continue;
      }
      const bin = productBin(productRoot, hookCommand);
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
    return { checks, limitation: probeCwd.limitation };
  } finally {
    probeCwd.cleanup();
  }
}

