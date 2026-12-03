// 修复步骤单独测：收紧动作和 stderr 都从参数注进来，不碰真的用户根、不写真的 stderr。
// 钉三件事：没收紧成功就带原因回来；失败一定在 stderr 留一行但不重复；成功和缺根都算没失败。

import { test } from "node:test";
import assert from "node:assert/strict";
import { runPermissionFix } from "../src/commands/doctor/repair.js";

type Fix = Parameters<typeof runPermissionFix>[1];

function capture(): { sink: { write(message: string): unknown }; lines: string[] } {
  const lines: string[] = [];
  return { sink: { write(message: string) { lines.push(message); } }, lines };
}

test("runPermissionFix：store 已经写过权限失败那句就不再写第二行", () => {
  const { sink, lines } = capture();
  const fix: Fix = (_env, warn, opts) => {
    assert.equal(opts?.force, true, "修复必须强制重跑，不吃缓存");
    warn("[anysearch] 用户根没能收紧权限（拒绝访问）\n");
    return { ok: false, reason: "拒绝访问", warned: true };
  };

  const result = runPermissionFix({ env: {} }, fix, sink);

  assert.deepEqual(result, { failure: "拒绝访问" });
  assert.equal(lines.join(""), "[anysearch] 用户根没能收紧权限（拒绝访问）\n", "不要在同一件事上再写一行");
});

test("runPermissionFix：调用没写权限警告时（比如已被去重），失败原因补一行 stderr", () => {
  const { sink, lines } = capture();

  // This is the shape after trackCliCommand already warned about the same root:
  // ensureUserRootProtected's once-per-root dedupe stays silent.
  const result = runPermissionFix({ env: {} }, () => ({ ok: false, reason: "拒绝访问" }), sink);

  assert.deepEqual(result, { failure: "拒绝访问" });
  assert.equal(lines.join(""), "权限收紧没有成功：拒绝访问\n");
});

test("runPermissionFix：只有「记录写不进去」的警告不算权限警告，仍要补失败那句", () => {
  const { sink, lines } = capture();
  const fix: Fix = (_env, warn) => {
    warn("[anysearch] 用户根权限记录写不进去（磁盘满了）\n");
    return { ok: false, reason: "拒绝访问", warned: false };
  };

  const result = runPermissionFix({ env: {} }, fix, sink);

  assert.deepEqual(result, { failure: "拒绝访问" });
  assert.equal(
    lines.join(""),
    "[anysearch] 用户根权限记录写不进去（磁盘满了）\n权限收紧没有成功：拒绝访问\n",
  );
});

test("runPermissionFix：没有原因时说「未知原因」，不只报一句空话", () => {
  const { sink, lines } = capture();

  const result = runPermissionFix({ env: {} }, () => ({ ok: false }), sink);

  assert.deepEqual(result, { failure: "未知原因" });
  assert.equal(lines.join(""), "权限收紧没有成功：未知原因\n");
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
