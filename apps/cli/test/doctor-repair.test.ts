// 修复步骤单独测：收紧动作和 stderr 都从参数注进来，不碰真的用户根、不写真的 stderr。
// 钉三件事：没收紧成功就带原因回来并写一行 stderr；成功和「用户根还不存在」都算没失败。

import { test } from "node:test";
import assert from "node:assert/strict";
import { runPermissionFix } from "../src/commands/doctor/repair.js";

type Fix = Parameters<typeof runPermissionFix>[1];

function capture(): { sink: { write(message: string): unknown }; lines: string[] } {
  const lines: string[] = [];
  return { sink: { write(message: string) { lines.push(message); } }, lines };
}

test("runPermissionFix：没收紧成功就带原因回来，并写一行 stderr", () => {
  const { sink, lines } = capture();
  const fix: Fix = (_env, _warn, opts) => {
    assert.equal(opts?.force, true, "修复必须强制重跑，不吃缓存");
    return { ok: false, reason: "拒绝访问" };
  };

  const result = runPermissionFix({ env: {} }, fix, sink);

  assert.deepEqual(result, { failure: "拒绝访问" });
  assert.equal(lines.join(""), "权限收紧没有成功：拒绝访问\n");
});

test("runPermissionFix：没有原因时说「未知原因」，不只报一句空话", () => {
  const { sink, lines } = capture();

  const result = runPermissionFix({ env: {} }, () => ({ ok: false }), sink);

  assert.deepEqual(result, { failure: "未知原因" });
  assert.match(lines.join(""), /权限收紧没有成功：未知原因/);
});

test("runPermissionFix：成功什么都不报，数据层只看空结果", () => {
  const { sink, lines } = capture();

  const result = runPermissionFix({ env: {} }, () => ({ ok: true }), sink);

  assert.deepEqual(result, {});
  assert.deepEqual(lines, [], "成功不该往 stderr 写东西");
});

test("runPermissionFix：用户根还不存在不算失败，也不吓用户", () => {
  const { sink, lines } = capture();

  const result = runPermissionFix(
    { env: {} },
    () => ({ ok: false, missingRoot: true, reason: "用户根还不存在" }),
    sink,
  );

  assert.deepEqual(result, {});
  assert.deepEqual(lines, []);
});
