// 数据层直接喂上下文就能测：不设 HOME、不起整条 ans doctor。
//
// 钉的是行名和顺序（路径 → 布局 → 备份 → 两条积压 → 访问保护 → 常驻插件服务）、正常路径的状态说法，
// 以及库读不了时只坏对应的那几行。修权限失败那一行也在这里验：原因经 ctx.repair 进来。
// 常驻插件服务那一行默认只读令牌和地址，不联网、不创建令牌；--live 才带令牌探 /health。
// 层怎么兜、退出码怎么算仍归命令层和 diagnostics，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { produceData } from "../src/commands/doctor/data.js";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-data-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function envAt(root: string, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { USERPROFILE: root, HOME: root, ...over };
}

/** 一条这台机器、这个账户写下但没收紧成功的记录；at 决定它算不算“刚失败”。 */
function failureRecord(at: Date, reason = "拒绝访问"): string {
  return JSON.stringify({
    version: 2,
    platform: process.platform,
    user: userInfo().username,
    host: hostname(),
    roots: [],
    ok: false,
    reason,
    at: at.toISOString(),
  });
}

function seedPermissions(root: string, record: string): void {
  mkdirSync(join(root, ".ans"), { recursive: true });
  writeFileSync(join(root, ".ans", ".permissions.json"), record, "utf8");
}

test("produceData：空家目录报路径、布局、访问保护、常驻插件服务四行，都归数据层", async () => {
  await withRoot(async (root) => {
    const entries = await produceData({ env: envAt(root), repair: {} });

    assert.deepEqual(entries.map((entry) => entry.name), [
      "durable DB path", "库布局", "数据访问保护", "常驻插件服务",
    ]);
    assert.ok(entries.every((entry) => entry.layer === "data"), "整层都归 data");
    assert.ok(entries.every((entry) => entry.mode === "offline"), "数据层全是离线检查");
    assert.equal(entries[0]?.state, "unconfigured");
    assert.match(entries[0]?.detail ?? "", /还没建/);
    assert.equal(entries[1]?.state, "ready");
    assert.equal(entries[1]?.detail, "还没有库，第一次用时按当前布局建");
    assert.equal(entries[2]?.state, "unconfigured");
    assert.match(entries[2]?.detail ?? "", /还没有用户根/);
    assert.equal(entries[3]?.state, "unconfigured");
    assert.match(entries[3]?.detail ?? "", /手动启动 ans-plugin-server/);
    assert.equal(existsSync(join(root, ".ans", "server-token")), false, "离线检查不创建安装令牌");

    const liveEntries = await produceData({ env: envAt(root), repair: {}, live: true });
    const liveRow = liveEntries.find((entry) => entry.name === "常驻插件服务");
    assert.equal(liveRow?.state, "unconfigured", "even --live does not probe without a token");
    assert.equal(liveRow?.mode, "offline");
    assert.equal(existsSync(join(root, ".ans", "server-token")), false, "--live does not create a token either");
  });
});

test("produceData：内存库不探目录、不报积压", async () => {
  await withRoot(async (root) => {
    const entries = await produceData({ env: envAt(root, { ANS_DB_PATH: ":memory:" }), repair: {} });

    assert.deepEqual(entries.map((entry) => entry.name), [
      "durable DB path", "库布局", "数据访问保护", "常驻插件服务",
    ]);
    assert.equal(entries[0]?.state, "unconfigured");
    assert.match(entries[0]?.detail ?? "", /内存库/);
    assert.equal(entries[1]?.detail, "内存库，不落盘");
  });
});

test("produceData：库文件读不了只坏库布局和向量那几行，后面的检查照常出结果", async () => {
  await withRoot(async (root) => {
    const dbPath = join(root, "not-a-library.db");
    writeFileSync(dbPath, "这不是一个 sqlite 库");

    const entries = await produceData({ env: envAt(root, { ANS_DB_PATH: dbPath }), repair: {} });

    assert.equal(entries[0]?.name, "durable DB path");
    assert.equal(entries[0]?.state, "ready");
    const layout = entries.find((entry) => entry.name === "库布局");
    assert.equal(layout?.state, "failed", layout?.detail);
    assert.ok(entries.some((entry) => entry.name === "数据访问保护"), "库读不了不能把访问保护带走");
    assert.equal(entries.at(-1)?.name, "常驻插件服务", "库读不了也不能把插件服务那行带走");
  });
});

test("produceData：库路径算不出来只记一条未检查，别的行照常", async () => {
  await withRoot(async (root) => {
    const entries = await produceData(
      { env: envAt(root), repair: {} },
      {
        resolveDbPath: () => { throw new Error("家目录认不出"); },
        readMigrationStatus: () => { throw new Error("不该走到这一步"); },
      },
    );

    assert.deepEqual(entries.map((entry) => entry.name), ["durable DB path", "数据访问保护", "常驻插件服务"]);
    const row = entries[0]!;
    assert.equal(row.state, "unchecked", "没算出来是没查成，不是坏了");
    assert.equal(row.layer, "data");
    assert.equal(row.crashed, true, "按行崩掉也要能被 JSON 消费方认出来");
    assert.match(row.detail ?? "", /库路径没算出来，这一步没查成：家目录认不出/);
  });
});

test("produceData：迁移状态读不出来，只把库布局换成未检查", async () => {
  await withRoot(async (root) => {
    const entries = await produceData(
      { env: envAt(root), repair: {} },
      {
        resolveDbPath: () => join(root, "missing.db"),
        readMigrationStatus: () => { throw new Error("读表炸了"); },
      },
    );

    assert.deepEqual(entries.map((entry) => entry.name), [
      "durable DB path", "库布局", "数据访问保护", "常驻插件服务",
    ]);
    assert.equal(entries[0]?.state, "ready", "路径这一步是好的（目录在、可写）");
    const layout = entries[1]!;
    assert.equal(layout.state, "unchecked");
    assert.equal(layout.crashed, true, "按行崩掉也要能被 JSON 消费方认出来");
    assert.match(layout.detail ?? "", /迁移状态没读出来，这一步没查成：读表炸了/);
    assert.equal(entries[2]?.name, "数据访问保护", "后面的检查照常出结果");
  });
});

test("produceData：修复失败写进访问保护那一行，别的行不受影响", async () => {
  await withRoot(async (root) => {
    mkdirSync(join(root, ".ans"), { recursive: true });

    const entries = await produceData({ env: envAt(root), repair: { failure: "拒绝访问" } });

    assert.equal(entries[0]?.name, "durable DB path");
    const row = entries.find((entry) => entry.name === "数据访问保护");
    assert.equal(row?.state, "failed");
    assert.match(row?.detail ?? "", /权限收紧失败：拒绝访问/);
  });
});

test("produceData：刚失败过的记录说重试窗口，不说下次命令就重跑", async () => {
  await withRoot(async (root) => {
    seedPermissions(root, failureRecord(new Date(Date.now() - 60 * 60 * 1000)));

    const entries = await produceData({ env: envAt(root), repair: {} });

    const row = entries.find((entry) => entry.name === "数据访问保护");
    assert.equal(row?.state, "unchecked");
    assert.match(row?.detail ?? "", /上次核对没过（拒绝访问）；这条记录 24 小时后会自动重试/);
    assert.doesNotMatch(row?.detail ?? "", /下次跑命令会重跑/);
  });
});

async function withPluginServer(
  handler: (req: { url?: string; authorization?: string }, res: ServerResponse) => void,
  run: (url: string, requests: Array<{ url?: string; authorization?: string }>) => Promise<void>,
): Promise<void> {
  const requests: Array<{ url?: string; authorization?: string }> = [];
  const server = createServer((req, res) => {
    const entry = { url: req.url, authorization: req.headers.authorization };
    requests.push(entry);
    handler(entry, res);
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  try {
    await run("http://127.0.0.1:" + port, requests);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

/** 一个已经释放的本地端口：连过去会连接失败。 */
async function deadPortUrl(): Promise<string> {
  const probe = createTcpServer();
  const listening = Promise.withResolvers<void>();
  probe.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = probe.address();
  const port = address && typeof address === "object" ? address.port : 0;
  const closed = Promise.withResolvers<void>();
  probe.close(() => closed.resolve());
  await closed.promise;
  return "http://127.0.0.1:" + port;
}

/** 插件服务在这份家目录里的只读记录：令牌文件 + 已发布地址。 */
function seedPluginService(root: string, url: string, token = "plugin-doctor-token"): void {
  mkdirSync(join(root, ".ans"), { recursive: true });
  writeFileSync(join(root, ".ans", "server-token"), token + "\n", "utf8");
  writeFileSync(join(root, ".ans", "server.json"), JSON.stringify({
    url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }), "utf8");
}

test("produceData：有安装令牌和已发布地址、没 --live 时常驻插件服务报未检查，不联网也不建令牌", async () => {
  await withRoot(async (root) => {
    await withPluginServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok" }));
    }, async (url, requests) => {
      seedPluginService(root, url);

      const entries = await produceData({ env: envAt(root), repair: {} });

      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "unchecked");
      assert.equal(row?.mode, "offline");
      assert.match(row?.detail ?? "", new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(row?.detail ?? "", /--live/);
      assert.equal(requests.length, 0, "离线检查不探 /health");
    });
  });
});

test("produceData：有安装令牌但注册表里没有已发布地址时报未配置，live 也不探默认端口", async () => {
  await withRoot(async (root) => {
    mkdirSync(join(root, ".ans"), { recursive: true });
    writeFileSync(join(root, ".ans", "server-token"), "token-only\n", "utf8");

    for (const live of [false, true]) {
      const entries = await produceData({ env: envAt(root), repair: {}, live });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "unconfigured");
      assert.equal(row?.mode, "offline");
      assert.match(row?.detail ?? "", /没有已发布地址/);
      assert.doesNotMatch(row?.detail ?? "", /已发布地址 http/);
    }
  });
});

test("produceData：ANS_SERVER_URL 不是 loopback 地址时不回显原始串也不探", async () => {
  await withRoot(async (root) => {
    mkdirSync(join(root, ".ans"), { recursive: true });
    writeFileSync(join(root, ".ans", "server-token"), "doctor-secret\n", "utf8");
    const env = envAt(root, { ANS_SERVER_URL: "http://user:secret@example.com:33333/path" });

    const entries = await produceData({ env, repair: {}, live: true });

    const row = entries.find((entry) => entry.name === "常驻插件服务");
    assert.equal(row?.state, "unchecked");
    assert.equal(row?.mode, "offline");
    assert.match(row?.detail ?? "", /不是 loopback 地址/);
    assert.equal((row?.detail ?? "").includes("secret"), false);
    assert.equal((row?.detail ?? "").includes("example.com"), false);
  });
});

test("produceData --live：常驻插件服务带令牌探 /health，200 报可用，401/500 报失败", async () => {
  await withRoot(async (root) => {
    await withPluginServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", timestamp: 1 }));
    }, async (url, requests) => {
      seedPluginService(root, url, "doctor-live-token");
      const entries = await produceData({ env: envAt(root), repair: {}, live: true });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "ready");
      assert.equal(row?.mode, "live");
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.url, "/health");
      assert.equal(requests[0]?.authorization, "Bearer doctor-live-token");
    });

    await withPluginServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    }, async (url) => {
      seedPluginService(root, url);
      const entries = await produceData({ env: envAt(root), repair: {}, live: true });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "failed");
      assert.equal(row?.mode, "live");
      assert.match(row?.detail ?? "", /HTTP 401/);
    });

    await withPluginServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "boom" }));
    }, async (url) => {
      seedPluginService(root, url);
      const entries = await produceData({ env: envAt(root), repair: {}, live: true });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "failed");
      assert.equal(row?.mode, "live");
      assert.match(row?.detail ?? "", /HTTP 500/);
    });

    await withPluginServer((req, res) => {
      assert.equal(req.authorization, "Bearer plugin-doctor-token");
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "forbidden" }));
    }, async (url) => {
      seedPluginService(root, url);
      const entries = await produceData({ env: envAt(root), repair: {}, live: true });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "failed");
      assert.match(row?.detail ?? "", /HTTP 403/);
      assert.doesNotMatch(row?.detail ?? "", /令牌/);
    });

    await withPluginServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok" }));
    }, async (url) => {
      seedPluginService(root, url);
      const entries = await produceData({ env: envAt(root), repair: {}, live: true });
      const row = entries.find((entry) => entry.name === "常驻插件服务");
      assert.equal(row?.state, "failed");
      assert.match(row?.detail ?? "", /缺少 timestamp/);
    });
  });
});

test("produceData --live：插件服务连不上时报失败", async () => {
  await withRoot(async (root) => {
    const deadUrl = await deadPortUrl();
    seedPluginService(root, deadUrl);
    const entries = await produceData({ env: envAt(root), repair: {}, live: true });
    const row = entries.find((entry) => entry.name === "常驻插件服务");
    assert.equal(row?.state, "failed");
    assert.equal(row?.mode, "live");
    assert.match(row?.detail ?? "", /连不上/);
    assert.ok((row?.detail ?? "").includes(deadUrl + "/health"));
  });
});

test("produceData：过了重试窗口的失败记录说下次命令会重跑", async () => {
  await withRoot(async (root) => {
    seedPermissions(root, failureRecord(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)));

    const entries = await produceData({ env: envAt(root), repair: {} });

    const row = entries.find((entry) => entry.name === "数据访问保护");
    assert.equal(row?.state, "unchecked");
    assert.match(row?.detail ?? "", /上次核对没过（拒绝访问）；下次跑命令会重跑一遍并重新核对/);
    assert.doesNotMatch(row?.detail ?? "", /自动重试/);
  });
});
