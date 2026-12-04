// 能力层直接喂上下文就能测：不设 HOME、不跑整条 ans doctor。
//
// 钉的是六段的行名和顺序、整层归 capability，以及「凭据只从 ctx 来」这件事：
// 凭据文件在临时家目录里根本不存在，层里却能按传进来的结果给三家的 key 下结论。
// --live 那组把端点指到本地 500 的假端点，证明注入跟着 ctx 透传、不碰真上游。
// 行怎么渲染、退出码怎么算仍归 diagnostics 和命令层，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { produceCapability } from "../src/commands/doctor/capability.js";
import type { DoctorContext } from "../src/commands/doctor/context.js";
import type { ProductIdentity } from "../src/build-identity.js";

const PROVIDER_ROWS = [
  "provider tavily",
  "provider exa",
  "provider anysearch",
  "内存会话库",
  "vector arm",
  "领域 TOML 解析",
  "user credential file",
  "信息源 tavily",
  "信息源 exa",
  "信息源 anysearch",
  "配置文件（用户级）",
  "配置文件（项目级）",
  "模型配置",
  "模型密钥",
  "真实模型调用",
  "真实检索调用",
];

function identityAt(packageRoot: string): ProductIdentity {
  return { packageRoot, packageName: "@anysearch-cli/cli", info: null, buildId: null, source: "checkout" };
}

/**
 * 一个临时家目录 + 一份干净的环境；用例只管怎么拼 ctx。
 * 环境是传进去的，不是改 process.env —— 层里读不到外面，测试也就不必动外来状态。
 */
async function withSandbox(
  run: (make: (over: Partial<DoctorContext>) => DoctorContext, root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-capability-"));
  try {
    await run((over = {}) => ({
      identity: identityAt(root),
      cwd: root,
      configHome: root,
      credentials: { warnings: [] },
      credentialFile: { bindings: [] },
      live: false,
      db: { path: ":memory:" },
      env: { HOME: root, USERPROFILE: root },
      repair: {},
      ...over,
    }), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function sourceRows(entries: Awaited<ReturnType<typeof produceCapability>>) {
  return entries.filter((entry) => entry.name.startsWith("信息源 "));
}

test("produceCapability: 六段的行名和顺序固定，整层归 capability", async () => {
  await withSandbox(async (make) => {
    const entries = await produceCapability(make());
    assert.deepEqual(entries.slice(0, PROVIDER_ROWS.length).map((entry) => entry.name), PROVIDER_ROWS);
    assert.ok(entries.every((entry) => entry.layer === "capability"), "整层都归 capability");

    // 没配 key：三家都是未配置，不是失败。
    for (const entry of sourceRows(entries)) {
      assert.equal(entry.state, "unconfigured", entry.name + "：" + entry.detail);
      assert.equal(entry.mode, "offline");
    }
    // 两条真调用行永远未检查，模式是 live；--live 也不改它们。
    for (const name of ["真实模型调用", "真实检索调用"]) {
      const entry = entries.find((candidate) => candidate.name === name);
      assert.equal(entry?.state, "unchecked", name);
      assert.equal(entry?.mode, "live", name);
    }
  });
});

test("produceCapability: 凭据从 ctx 来，层里不再读凭据文件", async () => {
  await withSandbox(async (make) => {
    const entries = await produceCapability(make({
      credentials: {
        warnings: [],
        tavily: { apiKey: "tvly-from-ctx", source: "env" },
        exa: { apiKey: "exa-from-ctx", source: "env" },
        anysearch: { apiKey: "ans-from-ctx", endpoint: "http://127.0.0.1:9/mcp", source: "env" },
      },
    }));

    // 临时家目录里没有这个文件；这一行说的是「还没建」，不是「读坏了」。
    const file = entries.find((entry) => entry.name === "user credential file");
    assert.equal(file?.state, "ready", file?.detail);
    assert.match(file?.detail ?? "", /\(not created yet\)/);

    for (const entry of sourceRows(entries)) {
      assert.equal(entry.state, "ready", entry.name + "：" + entry.detail);
      assert.equal(entry.mode, "offline");
      assert.match(entry.detail ?? "", /auth 没验/);
    }
  });
});

test("produceCapability: --live 与端点注入跟着 ctx 走，不碰真上游", async () => {
  const requests: string[] = [];
  const server = createServer((req, res: ServerResponse) => {
    requests.push(req.url ?? "");
    req.resume();
    res.writeHead(500, { "content-type": "application/json" }).end("{}");
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  const base = "http://127.0.0.1:" + port;
  try {
    await withSandbox(async (make) => {
      const entries = await produceCapability(make({
        live: true,
        credentials: {
          warnings: [],
          tavily: { apiKey: "tvly-live", source: "env" },
          exa: { apiKey: "exa-live", source: "env" },
          anysearch: { apiKey: "ans-live", source: "env" },
        },
        endpoints: { tavily: base + "/tavily", exa: base + "/exa", anysearch: base + "/mcp" },
      }));

      // 500 是上游抽风，只能算未检查；三行都要标「实测」。
      for (const entry of sourceRows(entries)) {
        assert.equal(entry.state, "unchecked", entry.name + "：" + entry.detail);
        assert.equal(entry.mode, "live", entry.name);
      }
      for (const path of ["/tavily/usage", "/exa/search", "/mcp"]) {
        assert.ok(requests.includes(path), "假端点没收到 " + path + "：" + requests.join(", "));
      }
    });
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test("produceCapability: 领域段把生效域、各启用项和坏文件都报出来", async () => {
  await withSandbox(async (make, root) => {
    const domains = join(root, "domains");
    mkdirSync(domains);
    writeFileSync(join(domains, "cap-good.toml"), [
      'name = "cap-good"',
      'description = "doctor capability layer test"',
      "",
      "[settings]",
      'language = "TypeScript"',
      "",
      "[skills]",
      'active = ["cap-skill"]',
      "",
      "[sources]",
      'enabled = ["tavily"]',
      'urlAllowlist = ["example.com"]',
      "",
      "[rag]",
      'adapter = "none"',
      "",
      "[hooks]",
      'toolWhitelist = ["ctx_execute"]',
      "",
      "[[prompts]]",
      'name = "cap"',
      'content = "hello"',
    ].join("\n"));
    writeFileSync(join(domains, "cap-bad.toml"), 'name = "cap-bad"\n[rag\nadapter = "none"\n');
    const env = { HOME: root, USERPROFILE: root, ANS_DOMAINS_DIR: domains, ANS_DOMAIN: "cap-good" };

    const entries = await produceCapability(make({ env }));
    const row = (name: string) => entries.find((entry) => entry.name === name);
    assert.equal(row("当前领域 cap-good")?.state, "ready", row("当前领域 cap-good")?.detail);
    assert.equal(row("领域 sources.enabled")?.state, "ready", row("领域 sources.enabled")?.detail);
    assert.equal(row("领域 skills.active")?.state, "ready", row("领域 skills.active")?.detail);
    assert.equal(row("领域 hooks.toolWhitelist")?.state, "ready", row("领域 hooks.toolWhitelist")?.detail);
    assert.equal(row("领域 prompts")?.state, "ready", row("领域 prompts")?.detail);
    assert.equal(row("领域 rag.adapter")?.state, "ready", row("领域 rag.adapter")?.detail);
    assert.equal(row("领域 urlAllowlist")?.state, "ready", row("领域 urlAllowlist")?.detail);
    assert.equal(row("领域文件 cap-good")?.state, "ready", row("领域文件 cap-good")?.detail);
    // 解析失败的行用带后缀的文件名，成功的那行用去掉后缀的领域名。
    assert.equal(row("领域文件 cap-bad.toml")?.state, "failed", row("领域文件 cap-bad.toml")?.detail);
  });
});

test("produceCapability: 声明了找不到的领域报失败，不冒充可用", async () => {
  await withSandbox(async (make, root) => {
    const domains = join(root, "domains");
    mkdirSync(domains);
    const env = { HOME: root, USERPROFILE: root, ANS_DOMAINS_DIR: domains, ANS_DOMAIN: "cap-missing" };

    const entries = await produceCapability(make({ env }));
    const active = entries.find((entry) => entry.name === "当前领域 cap-missing");
    assert.equal(active?.state, "failed", active?.detail);
    assert.equal(active?.mode, "offline");
    assert.match(active?.detail ?? "", /声明了但建不起来/);
  });
});
