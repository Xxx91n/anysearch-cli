// 三条手工探针的凭据接线（#506 / spec #497 第 1 节）。
//
// 缝在最高处：跑的是用户实际执行的那三个脚本（plain `node <文件>`，不是 tsx），
// 打的是本地桩，所以不需要活 key，也不碰真上游。断言的全是外部行为：
//
//  1. 三档 keySource（env / user / none）和请求上的 Authorization 对得上；
//     key 只在 ~/.ans/credentials.json 里时也必须带 Authorization —— 这是 #422 的教训。
//  2. --nokey 是显式匿名臂：env 和文件里都有 key，也不发头。
//  3. 凭据文件坏了 → credentialWarning，不是「没配 key」。
//  4. key 的值不出现在 stdout / stderr / 台账里。
//  5. anysearch 的 endpoint 只认 ANYSEARCH_ENDPOINT：凭据文件里塞的 endpoint 不改变请求地址。
//  6. probe schema 升到 @2、Tavily 探针升到 @3（D 臂轮询证据）；退出码语义没变（tavily 没 key 仍然退 2）。
//
// 住在 retriever、读的却是 store 的源码：retriever 不依赖 store（反向会成环），所以按包选车道
// 的 CI 和 pre-push 在「只改 credentials.ts」时选不到这条测试。改 providers/ 是无主路径，会跑
// 全部车道；凭据解析本身的契约仍由 store 自己的测试盯着（CHANGELOG 的 Known limits 记着这条）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const KEY = "probe-test-key-0123456789";
const RAW = "providers/anysearch/probe-anysearch-mcp-raw.ts";
const PROVIDER = "providers/anysearch/probe-anysearch-provider.ts";
const TAVILY = "providers/tavily/probe-tavily-domains.mjs";
const TAVILY_ARM_D = "D-research-endpoint";
const TAVILY_ARM_D_EXCLUDE = "D-research-exclude-domains";
const TAVILY_D_ARMS = [TAVILY_ARM_D, TAVILY_ARM_D_EXCLUDE];

/** 子进程不许继承宿主机的真 key / 真地址：这几家的开关一出现就删掉，新增开关不用回来补名单。 */
const SCRUBBED_ENV_PREFIX = /^(?:ANYSEARCH_|TAVILY_|EXA_|PROBE_|ANS_PROBE_)/;

interface Recorded {
  method: string;
  path: string;
  body: string;
  authorization?: string;
}

interface ResearchResponse {
  status: number;
  payload?: unknown;
  /** 不写回包，让客户端自己按超时/预算中止（测试轮询超时用）。 */
  stall?: boolean;
}

/** D 臂桩：POST /research 发任务，GET /research/{request_id} 按轮询次数回状态。 */
interface ResearchStub {
  post?: (body: Record<string, unknown>, shot: number) => ResearchResponse;
  get?: (info: { requestId: string; shot: number; poll: number; body: Record<string, unknown> }) => ResearchResponse;
}

/**
 * 本地桩：一个服务器同时当两用——`/search` 和 `/research` 按臂回 Tavily 的 JSON，
 * 其余路径回 JSON-RPC（initialize / notifications / tools/call）。
 * Tavily 的臂靠请求正文分：prefer 回域外，父域查询回它自己的子域。
 */
async function withStub(
  run: (base: string, requests: Recorded[]) => Promise<void>,
  research?: ResearchStub,
): Promise<void> {
  const requests: Recorded[] = [];
  const researchShots = new Map<string, { shot: number; poll: number; body: Record<string, unknown> }>();
  let researchPosts = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        body,
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      });
      const send = (status: number, payload: unknown, contentType = "application/json") => {
        res.writeHead(status, { "content-type": contentType });
        res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
      };
      const respond = (out: ResearchResponse) => {
        if (out.stall || res.destroyed || res.writableEnded) return;
        send(out.status, out.payload ?? {});
      };
      if ((req.url ?? "").startsWith("/search")) {
        const payload = JSON.parse(body || "{}") as { include_domains?: string[]; include_domains_mode?: string };
        const allow = payload.include_domains ?? [];
        let urls: string[];
        if (allow[0] === "cloudflare.com") urls = ["https://developers.cloudflare.com/a"];
        else if (allow[0] === "developers.cloudflare.com") urls = ["https://developers.cloudflare.com/b"];
        else if (payload.include_domains_mode === "prefer") urls = ["https://outside.example/x"];
        else urls = ["https://pnpm.io/a"];
        send(200, { results: urls.map((url, i) => ({ title: "t" + i, url, content: "c" })) });
        return;
      }
      if (req.method === "POST" && req.url === "/research") {
        const payload = JSON.parse(body || "{}") as Record<string, unknown>;
        const shot = ++researchPosts;
        const post: (body: Record<string, unknown>, shot: number) => ResearchResponse = research?.post
          ?? ((_b, n) => ({ status: 201, payload: { request_id: "req-" + n, status: "pending" } }));
        const out = post(payload, shot);
        const requestId = (out.payload as { request_id?: unknown } | undefined)?.request_id;
        if (typeof requestId === "string") researchShots.set(requestId, { shot, poll: 0, body: payload });
        respond(out);
        return;
      }
      const researchMatch = /^\/research\/([^/?#]+)/.exec(req.url ?? "");
      if (req.method === "GET" && researchMatch) {
        const requestId = decodeURIComponent(researchMatch[1]!);
        const known = researchShots.get(requestId);
        const shot = known?.shot ?? 0;
        const poll = (known?.poll ?? 0) + 1;
        if (known) known.poll = poll;
        const get: (info: { requestId: string; shot: number; poll: number; body: Record<string, unknown> }) => ResearchResponse = research?.get
          ?? ((i) => (i.poll <= 1
            ? { status: 202, payload: { status: "pending" } }
            : { status: 200, payload: { status: "completed", sources: [{ url: "https://pnpm.io/a" }] } }));
        respond(get({ requestId, shot, poll, body: known?.body ?? {} }));
        return;
      }
      const message = JSON.parse(body) as { id?: number; method?: string };
      if (message.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === "initialize") {
        send(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25" } });
        return;
      }
      if (message.method === "tools/call") {
        send(200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "## Search Results (1 results, 12ms)\n### 1. Example\n- **URL**: https://example.com/a\nsnippet" }],
          },
        });
        return;
      }
      send(200, { jsonrpc: "2.0", id: message.id, result: {} });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run("http://127.0.0.1:" + port, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** 一个只有本用例会读的临时 HOME；凭据文件放在 `~/.ans/credentials.json`。 */
function makeHome(label: string, credentials?: string): string {
  const home = mkdtempSync(join(tmpdir(), "ans506-" + label + "-"));
  mkdirSync(join(home, ".ans"), { recursive: true });
  if (credentials !== undefined) writeFileSync(join(home, ".ans", "credentials.json"), credentials, "utf8");
  return home;
}

function bindingsFile(provider: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ bindings: [{ provider, apiKey: KEY, ...extra }] }, null, 2);
}

function probeEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of Object.keys(env)) if (SCRUBBED_ENV_PREFIX.test(name)) delete env[name];
  return { ...env, ...extra };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runProbe(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, script), ...args], { cwd: REPO_ROOT, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** 探针的 stdout 是一份（可能缩进的）JSON；取最后那一份。 */
function readJson(stdout: string): Record<string, unknown> {
  const text = stdout.trim();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    const line = text.split("\n").filter((l) => l.trim().startsWith("{")).pop();
    assert.ok(line, "探针没有打印 JSON：" + stdout);
    return JSON.parse(line) as Record<string, unknown>;
  }
}

function assertNoKey(result: RunResult, what: string): void {
  assert.ok(!result.stdout.includes(KEY), what + " 的 stdout 里出现了 key 的值");
  assert.ok(!result.stderr.includes(KEY), what + " 的 stderr 里出现了 key 的值");
}

function anySearchEndpoint(base: string): string {
  return base + "/mcp";
}

// ── anysearch raw 探针 ───────────────────────────────────────────────────

test("anysearch raw：三档 keySource 和 Authorization 对得上", async () => {
  await withStub(async (base, requests) => {
    const endpoint = anySearchEndpoint(base);

    const fromEnv = await runProbe(RAW, [], probeEnv(makeHome("raw-env"), { ANYSEARCH_ENDPOINT: endpoint, ANYSEARCH_API_KEY: KEY }));
    const envOut = readJson(fromEnv.stdout);
    assert.equal(envOut["schema"], "anysearch/mcp-raw-probe@2");
    assert.equal(envOut["keySource"], "env");
    assert.equal(fromEnv.code, 0, "桩回的是结果形状：" + fromEnv.stdout + fromEnv.stderr);
    assertNoKey(fromEnv, "raw/env");
    assert.ok(
      requests.slice(-3).every((r) => r.method === "POST" && r.authorization === "Bearer " + KEY),
      "env 里的 key 必须上每一次请求头（MCP 三步都走 POST）",
    );

    const fromFile = await runProbe(RAW, [], probeEnv(makeHome("raw-user", bindingsFile("anysearch")), { ANYSEARCH_ENDPOINT: endpoint }));
    const userOut = readJson(fromFile.stdout);
    assert.equal(userOut["keySource"], "user", "user 指用户凭据文件");
    assert.equal(fromFile.code, 0, "key 只在凭据文件里也要跑通：" + fromFile.stdout + fromFile.stderr);
    assertNoKey(fromFile, "raw/user");
    assert.ok(
      requests.slice(-3).every((r) => r.authorization === "Bearer " + KEY),
      "#422：key 只在凭据文件里时以前会静默跑成不带 key 的一跑",
    );

    const none = await runProbe(RAW, [], probeEnv(makeHome("raw-none"), { ANYSEARCH_ENDPOINT: endpoint }));
    const noneOut = readJson(none.stdout);
    assert.equal(noneOut["keySource"], "none");
    assert.ok(requests.slice(-3).every((r) => r.authorization === undefined), "没 key 就不发 Authorization");
    assertNoKey(none, "raw/none");
  });
});

test("anysearch raw：--nokey 压掉两处的 key，文件坏了带 credentialWarning", async () => {
  await withStub(async (base, requests) => {
    const endpoint = anySearchEndpoint(base);

    const both = makeHome("raw-nokey", bindingsFile("anysearch"));
    const noKey = await runProbe(RAW, ["--nokey"], probeEnv(both, { ANYSEARCH_ENDPOINT: endpoint, ANYSEARCH_API_KEY: KEY }));
    const noKeyOut = readJson(noKey.stdout);
    assert.equal(noKeyOut["keySource"], "none", "--nokey 显式压掉 key");
    assert.ok(
      requests.every((r) => r.method === "POST" && r.authorization === undefined),
      "--nokey 时即使 env 和文件里都有 key，每一次请求也不发头",
    );
    assertNoKey(noKey, "raw/nokey");

    const broken = await runProbe(RAW, [], probeEnv(makeHome("raw-broken", "{ not json"), { ANYSEARCH_ENDPOINT: endpoint }));
    const brokenOut = readJson(broken.stdout);
    assert.equal(brokenOut["keySource"], "none");
    assert.match(String(brokenOut["credentialWarning"]), /credentials\.json/, "坏文件要说出是哪个文件");
    assertNoKey(broken, "raw/broken");
  });
});

test("anysearch raw：凭据文件里的 endpoint 不算数，只认 ANYSEARCH_ENDPOINT", async () => {
  await withStub(async (base, requests) => {
    const home = makeHome(
      "raw-endpoint",
      bindingsFile("anysearch", { endpoint: "https://stored.example/mcp" }),
    );
    const result = await runProbe(RAW, [], probeEnv(home, { ANYSEARCH_ENDPOINT: anySearchEndpoint(base) }));
    const out = readJson(result.stdout);
    assert.equal(out["endpointSource"], "env");
    assert.ok(requests.length > 0, "请求必须落到 ANYSEARCH_ENDPOINT 指的桩上，而不是文件里那个地址");
    assertNoKey(result, "raw/endpoint");
  });
});

// ── anysearch provider 探针 ──────────────────────────────────────────────

test("anysearch provider：解析出的 key 显式传进适配器，输出 keySource", async () => {
  await withStub(async (base, requests) => {
    const endpoint = anySearchEndpoint(base);

    const fromEnv = await runProbe(PROVIDER, [], probeEnv(makeHome("prov-env"), { ANYSEARCH_ENDPOINT: endpoint, ANYSEARCH_API_KEY: KEY }));
    const envOut = readJson(fromEnv.stdout);
    assert.equal(envOut["schema"], "anysearch/provider-probe@2");
    assert.equal(envOut["keySource"], "env");
    assert.equal(envOut["results"], 1, "适配器必须真的拿到结果：" + fromEnv.stdout + fromEnv.stderr);
    assert.equal(fromEnv.code, 0, "exit 0 是「这条臂活着」");
    assertNoKey(fromEnv, "provider/env");
    assert.ok(
      requests.slice(-3).every((r) => r.method === "POST" && r.authorization === "Bearer " + KEY),
      "适配器那条路也要带 key",
    );

    const fromFile = await runProbe(PROVIDER, [], probeEnv(makeHome("prov-user", bindingsFile("anysearch")), { ANYSEARCH_ENDPOINT: endpoint }));
    const userOut = readJson(fromFile.stdout);
    assert.equal(userOut["keySource"], "user");
    assert.equal(fromFile.code, 0, "key 只存在凭据文件里也要活着：" + fromFile.stdout + fromFile.stderr);
    assertNoKey(fromFile, "provider/user");
    assert.ok(
      requests.slice(-3).every((r) => r.authorization === "Bearer " + KEY),
      "适配器不能回读 process.env 兜底：解析出的 key 要显式传进去",
    );

    const none = await runProbe(PROVIDER, [], probeEnv(makeHome("prov-none"), { ANYSEARCH_ENDPOINT: endpoint }));
    const noneOut = readJson(none.stdout);
    assert.equal(noneOut["keySource"], "none");
    assert.ok(requests.slice(-3).every((r) => r.authorization === undefined));
    assertNoKey(none, "provider/none");
  });
});

test("anysearch provider：--nokey 压掉 key，文件坏了带 credentialWarning", async () => {
  await withStub(async (base, requests) => {
    const endpoint = anySearchEndpoint(base);

    const both = makeHome("prov-nokey", bindingsFile("anysearch"));
    const noKey = await runProbe(PROVIDER, ["--nokey"], probeEnv(both, { ANYSEARCH_ENDPOINT: endpoint, ANYSEARCH_API_KEY: KEY }));
    const noKeyOut = readJson(noKey.stdout);
    assert.equal(noKeyOut["keySource"], "none");
    assert.ok(requests.every((r) => r.method === "POST" && r.authorization === undefined), "--nokey 时每一次请求都不发 Authorization");
    assertNoKey(noKey, "provider/nokey");

    const broken = await runProbe(PROVIDER, [], probeEnv(makeHome("prov-broken", "{ not json"), { ANYSEARCH_ENDPOINT: endpoint }));
    const brokenOut = readJson(broken.stdout);
    assert.equal(brokenOut["keySource"], "none");
    assert.match(String(brokenOut["credentialWarning"]), /credentials\.json/);
    assertNoKey(broken, "provider/broken");
  });
});

// ── tavily 探针 ──────────────────────────────────────────────────────────

function readLedger(dir: string): Record<string, unknown> {
  const files = readdirSync(dir);
  const json = files.filter((name) => name.endsWith(".json"));
  assert.equal(json.length, 1, "一跑一份台账");
  for (const name of files) {
    assert.ok(!readFileSync(join(dir, name), "utf8").includes(KEY), "台账 " + name + " 里出现了 key 的值");
  }
  const ledger = JSON.parse(readFileSync(join(dir, json[0]!), "utf8")) as Record<string, unknown>;
  assert.equal(ledger["schema"], "anysearch/tavily-domain-probe@3");
  return ledger;
}

function ledgerDir(): string {
  return mkdtempSync(join(tmpdir(), "ans506-ledger-"));
}

test("tavily：三档 keySource，凭据文件里的 key 也会上请求头", async () => {
  await withStub(async (base, requests) => {
    const fromEnvDir = ledgerDir();
    const fromEnv = await runProbe(TAVILY, [], probeEnv(makeHome("tvly-env"), {
      PROBE_TAVILY_ENDPOINT: base,
      PROBE_TAVILY_OUT_DIR: fromEnvDir,
      TAVILY_API_KEY: KEY,
    }));
    const envLedger = readLedger(fromEnvDir);
    assert.equal(envLedger["keySource"], "env");
    assert.equal(fromEnv.code, 0, "B 臂证成了就退 0：" + fromEnv.stdout + fromEnv.stderr);
    assert.ok(requests.length >= 5, "A/B/C 三臂共 5 次调用");
    for (const request of requests) {
      assert.equal(request.method, "POST", "Tavily 的搜索调用都是 POST");
      assert.equal(request.authorization, "Bearer " + KEY, "每一次调用都要带 key");
      assert.ok(!request.path.startsWith("http"), "地址由 PROBE_TAVILY_ENDPOINT 决定");
    }
    assertNoKey(fromEnv, "tavily/env");

    requests.length = 0;
    const fromFileDir = ledgerDir();
    const fromFile = await runProbe(TAVILY, [], probeEnv(makeHome("tvly-user", bindingsFile("tavily")), {
      PROBE_TAVILY_ENDPOINT: base,
      PROBE_TAVILY_OUT_DIR: fromFileDir,
    }));
    const userLedger = readLedger(fromFileDir);
    assert.equal(userLedger["keySource"], "user");
    assert.equal(fromFile.code, 0, "key 只存在凭据文件里时以前会整轮 SKIPPED 退 2：" + fromFile.stdout + fromFile.stderr);
    assert.ok(requests.length >= 5, "凭据文件那一跑也要真的调用");
    for (const request of requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.authorization, "Bearer " + KEY, "凭据文件里的 key 也要上每一次调用（#422 要钉的就是这个）");
    }
    assertNoKey(fromFile, "tavily/user");
  });
});

test("tavily：两处都没 key 退 2，文件坏了带 credentialWarning", async () => {
  await withStub(async (base, requests) => {
    const noneDir = ledgerDir();
    const none = await runProbe(TAVILY, [], probeEnv(makeHome("tvly-none"), {
      PROBE_TAVILY_ENDPOINT: base,
      PROBE_TAVILY_OUT_DIR: noneDir,
    }));
    const noneLedger = readLedger(noneDir);
    assert.equal(noneLedger["keySource"], "none");
    assert.equal(none.code, 2, "没有 key 是「这一跑没有结论」，不是通过");
    assert.equal(requests.length, 0, "没 key 一个请求都不发");
    assert.ok((noneLedger["arms"] as Array<{ status: string }>).every((arm) => arm.status === "SKIPPED"));

    const brokenDir = ledgerDir();
    const broken = await runProbe(TAVILY, [], probeEnv(makeHome("tvly-broken", "{ not json"), {
      PROBE_TAVILY_ENDPOINT: base,
      PROBE_TAVILY_OUT_DIR: brokenDir,
    }));
    const brokenLedger = readLedger(brokenDir);
    assert.equal(brokenLedger["keySource"], "none");
    assert.match(String(brokenLedger["credentialWarning"]), /credentials\.json/, "坏文件要进台账");
    assert.match(broken.stderr, /credentialWarning/, "也别只在台账里说");
    assertNoKey(broken, "tavily/broken");
  });
});

interface LedgerArm {
  id: string;
  status: string;
  summary: string;
  evidence: Record<string, unknown> | null;
}

function armById(ledger: Record<string, unknown>, id: string): LedgerArm {
  const arm = (ledger["arms"] as LedgerArm[]).find((a) => a.id === id);
  assert.ok(arm, "台账里没有臂 " + id);
  return arm;
}

function researchEnv(home: string, base: string, dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return probeEnv(home, {
    PROBE_TAVILY_ENDPOINT: base,
    PROBE_TAVILY_OUT_DIR: dir,
    TAVILY_API_KEY: KEY,
    PROBE_TAVILY_RESEARCH: "1",
    PROBE_TAVILY_POLL_MS: "10",
    PROBE_TAVILY_POLL_BUDGET_MS: "2000",
    ...extra,
  });
}

function postResearch(body: Record<string, unknown>): ResearchResponse {
  return {
    status: 201,
    payload: { request_id: body["exclude_domains"] ? "req-exclude" : "req-soft", status: "pending" },
  };
}

test("tavily：D 臂 201 + 轮询 GET，带 exclude_domains 对照，LEAK 不影响退出码", async () => {
  await withStub(async (base, requests) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-main"), base, dir));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "D 臂判 LEAK 不算失败，B 臂证成照样退 0：" + result.stdout + result.stderr);

    const posts = requests
      .filter((r) => r.method === "POST" && r.path === "/research")
      .map((r) => ({ request: r, body: JSON.parse(r.body) as { include_domains?: string[]; exclude_domains?: string[] } }));
    assert.equal(posts.length, 2, "D 臂两发：软偏好 + exclude_domains 对照");
    const softPost = posts.find((p) => p.body.exclude_domains === undefined);
    const hardPost = posts.find((p) => Array.isArray(p.body.exclude_domains));
    assert.ok(softPost, "应有一发只带 include_domains");
    assert.ok(hardPost, "应有一发带 include_domains + exclude_domains");
    assert.deepEqual(softPost.body.include_domains, ["pnpm.io"]);
    assert.deepEqual(hardPost.body.include_domains, ["pnpm.io"]);
    assert.ok(hardPost.body.exclude_domains!.length > 0);
    for (const post of posts) assert.equal(post.request.authorization, "Bearer " + KEY, "POST /research 也要带 Authorization");

    const gets = requests.filter((r) => r.method === "GET" && r.path.startsWith("/research/"));
    assert.equal(gets.filter((r) => r.path === "/research/req-soft").length, 3, "软偏好发：202 pending → 200 in_progress → 200 completed");
    assert.equal(gets.filter((r) => r.path === "/research/req-exclude").length, 3, "exclude 发：202 pending → 200 in_progress → 200 completed");
    assert.equal(gets.length, 6, "只有这两发的轮询 GET");
    for (const get of gets) assert.equal(get.authorization, "Bearer " + KEY, "GET /research/{request_id} 也要带 Authorization");

    const soft = armById(ledger, TAVILY_ARM_D);
    assert.equal(soft.status, "LEAK", "sources[].url 落在 include_domains 外 → 软偏好漏出");
    assert.equal(soft.evidence?.["requestId"], "req-soft");
    assert.equal(soft.evidence?.["pollCount"], 3);
    assert.equal(soft.evidence?.["finalStatus"], "completed");

    const hard = armById(ledger, TAVILY_ARM_D_EXCLUDE);
    assert.equal(hard.status, "LEAK", "结果落进 exclude_domains → 硬黑名单漏出");
    assert.deepEqual(hard.evidence?.["leaks"], ["https://github.com/leak"], "只把落在 exclude_domains 里的 URL 算漏");
    assert.equal(hard.evidence?.["urlsCount"], 2);
    assert.equal(hard.evidence?.["leaksCount"], 1);
    assert.equal(hard.evidence?.["requestId"], "req-exclude");
    assert.equal(hard.evidence?.["pollCount"], 3);
    assert.equal(hard.evidence?.["finalStatus"], "completed");
    assert.deepEqual(
      (ledger["arms"] as LedgerArm[]).map((a) => a.id).slice(-2),
      [TAVILY_ARM_D, TAVILY_ARM_D_EXCLUDE],
      "两发并行后台账行序仍固定",
    );
    assertNoKey(result, "tavily/d-main");
  }, {
    post: postResearch,
    get: ({ poll, body }) => {
      if (poll === 1) return { status: 202, payload: { status: "pending" } };
      if (poll === 2) return { status: 200, payload: { status: "in_progress" } };
      if (!Array.isArray(body["exclude_domains"])) {
        return {
          status: 200,
          payload: { status: "completed", sources: [{ url: "https://outside.example/x" }, { url: "https://pnpm.io/a" }] },
        };
      }
      const excluded = (body["exclude_domains"] as string[])[0]!;
      return {
        status: 200,
        payload: { status: "completed", sources: [{ url: "https://" + excluded + "/leak" }, { url: "https://pnpm.io/b" }] },
      };
    },
  });
});

test("tavily：D 臂 failed 和轮询超时记 INCONCLUSIVE，不记 ERROR", async () => {
  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-failed"), base, dir));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "B 臂证成仍退 0：" + result.stdout + result.stderr);
    assert.ok((ledger["arms"] as LedgerArm[]).every((a) => a.status !== "ERROR"), "failed 不该记 ERROR");
    for (const id of TAVILY_D_ARMS) {
      const arm = armById(ledger, id);
      assert.equal(arm.status, "INCONCLUSIVE");
      assert.equal(arm.evidence?.["finalStatus"], "failed");
      assert.equal(arm.evidence?.["pollCount"], 1);
    }
    assertNoKey(result, "tavily/d-failed");
  }, {
    post: (body) => ({
      status: 202,
      payload: { request_id: body["exclude_domains"] ? "req-exclude" : "req-soft", status: "pending" },
    }),
    get: () => ({ status: 200, payload: { status: "failed" } }),
  });

  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-timeout"), base, dir, { PROBE_TAVILY_REQUEST_TIMEOUT_MS: "1000" }));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "B 臂证成仍退 0：" + result.stdout + result.stderr);
    assert.ok((ledger["arms"] as LedgerArm[]).every((a) => a.status !== "ERROR"), "轮询超时不该记 ERROR");
    for (const id of TAVILY_D_ARMS) {
      const arm = armById(ledger, id);
      assert.equal(arm.status, "INCONCLUSIVE");
      assert.ok(typeof arm.evidence?.["pollCount"] === "number" && (arm.evidence["pollCount"] as number) >= 1);
      assert.equal(arm.evidence?.["finalStatus"], "timeout");
      assert.equal(arm.evidence?.["pollCount"], 1);
    }
    assertNoKey(result, "tavily/d-timeout");
  }, {
    post: postResearch,
    get: () => ({ status: 202, payload: { status: "pending" }, stall: true }),
  });
});

test("tavily：D 臂轮询次数用完和预算用完记 INCONCLUSIVE", async () => {
  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-poll-limit"), base, dir, {
      PROBE_TAVILY_POLL_MS: "5",
      PROBE_TAVILY_POLL_BUDGET_MS: "5000",
      PROBE_TAVILY_MAX_POLLS: "3",
    }));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "B 臂证成时 D 臂没结论也不影响退出码：" + result.stdout + result.stderr);
    assert.ok((ledger["arms"] as LedgerArm[]).every((a) => a.status !== "ERROR"));
    for (const id of TAVILY_D_ARMS) {
      const arm = armById(ledger, id);
      assert.equal(arm.status, "INCONCLUSIVE");
      assert.equal(arm.evidence?.["finalStatus"], "pending");
      assert.equal(arm.evidence?.["pollOutcome"], "poll_limit");
      assert.equal(arm.evidence?.["pollCount"], 3, "轮询次数上限按 PROBE_TAVILY_MAX_POLLS 覆盖值收尾");
      assert.match(arm.summary, /poll limit exhausted/);
    }
    assertNoKey(result, "tavily/d-poll-limit");
  }, {
    post: postResearch,
    get: () => ({ status: 202, payload: { status: "pending" } }),
  });

  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-budget-exhausted"), base, dir, {
      PROBE_TAVILY_POLL_MS: "20",
      PROBE_TAVILY_POLL_BUDGET_MS: "200",
      PROBE_TAVILY_MAX_POLLS: "100",
    }));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "B 臂证成时 D 臂没结论也不影响退出码：" + result.stdout + result.stderr);
    assert.ok((ledger["arms"] as LedgerArm[]).every((a) => a.status !== "ERROR"));
    for (const id of TAVILY_D_ARMS) {
      const arm = armById(ledger, id);
      assert.equal(arm.status, "INCONCLUSIVE");
      assert.equal(arm.evidence?.["finalStatus"], "pending");
      assert.equal(arm.evidence?.["pollOutcome"], "budget");
      assert.ok((arm.evidence?.["pollCount"] as number) >= 2);
      assert.match(arm.summary, /budget exhausted/);
    }
    assertNoKey(result, "tavily/d-budget-exhausted");
  }, {
    post: postResearch,
    get: () => ({ status: 202, payload: { status: "pending" } }),
  });
});

test("tavily：D 臂空结果 INCONCLUSIVE，exclude_domains 没漏 PASS", async () => {
  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-empty"), base, dir));
    const ledger = readLedger(dir);
    assert.equal(result.code, 0, "B 臂证成仍退 0：" + result.stdout + result.stderr);
    for (const id of TAVILY_D_ARMS) {
      const arm = armById(ledger, id);
      assert.equal(arm.status, "INCONCLUSIVE", "completed 但 sources 为空是空结果，不判 PASS/LEAK");
      assert.equal(arm.evidence?.["finalStatus"], "completed");
      assert.equal(arm.evidence?.["pollCount"], 2);
    }
    assertNoKey(result, "tavily/d-empty");
  }, {
    post: postResearch,
    get: ({ poll }) => (poll === 1
      ? { status: 202, payload: { status: "pending" } }
      : { status: 200, payload: { status: "completed", sources: [] } }),
  });

  await withStub(async (base) => {
    const dir = ledgerDir();
    const result = await runProbe(TAVILY, [], researchEnv(makeHome("tvly-d-expass"), base, dir));
    const ledger = readLedger(dir);
    const hard = armById(ledger, TAVILY_ARM_D_EXCLUDE);
    assert.equal(hard.status, "PASS", "没漏且结果非空 → PASS");
    assert.equal(hard.evidence?.["finalStatus"], "completed");
    assert.equal(result.code, 0, "B 臂证成退 0：" + result.stdout + result.stderr);
    assertNoKey(result, "tavily/d-expass");
  }, {
    post: postResearch,
    get: ({ poll, body }) => (poll === 1
      ? { status: 202, payload: { status: "pending" } }
      : {
        status: 202,
        payload: {
          status: "completed",
          sources: !Array.isArray(body["exclude_domains"])
            ? [{ url: "https://pnpm.io/a" }]
            : [{ url: "https://pnpm.io/b" }, { url: "https://docs.rs/c" }],
        },
      }),
  });
});
