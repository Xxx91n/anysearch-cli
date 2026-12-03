// 数据层直接喂上下文就能测：不设 HOME、不起整条 ans doctor。
//
// 钉的是行名和顺序（路径 → 布局 → 备份 → 两条积压 → 访问保护）、正常路径的状态说法，
// 以及库读不了时只坏对应的那几行。修权限失败那一行也在这里验：原因经 ctx.repair 进来。
// 层怎么兜、退出码怎么算仍归命令层和 diagnostics，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("produceData：空家目录报路径、布局、访问保护三行，都归数据层", async () => {
  await withRoot(async (root) => {
    const entries = await produceData({ env: envAt(root), repair: {} });

    assert.deepEqual(entries.map((entry) => entry.name), ["durable DB path", "库布局", "数据访问保护"]);
    assert.ok(entries.every((entry) => entry.layer === "data"), "整层都归 data");
    assert.ok(entries.every((entry) => entry.mode === "offline"), "数据层全是离线检查");
    assert.equal(entries[0]?.state, "unconfigured");
    assert.match(entries[0]?.detail ?? "", /还没建/);
    assert.equal(entries[1]?.state, "ready");
    assert.equal(entries[1]?.detail, "还没有库，第一次用时按当前布局建");
    assert.equal(entries[2]?.state, "unconfigured");
    assert.match(entries[2]?.detail ?? "", /还没有用户根/);
  });
});

test("produceData：内存库不探目录、不报积压", async () => {
  await withRoot(async (root) => {
    const entries = await produceData({ env: envAt(root, { ANS_DB_PATH: ":memory:" }), repair: {} });

    assert.deepEqual(entries.map((entry) => entry.name), ["durable DB path", "库布局", "数据访问保护"]);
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
    assert.equal(entries.at(-1)?.name, "数据访问保护", "库读不了不能把访问保护带走");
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

    assert.deepEqual(entries.map((entry) => entry.name), ["durable DB path", "数据访问保护"]);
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

    assert.deepEqual(entries.map((entry) => entry.name), ["durable DB path", "库布局", "数据访问保护"]);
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
