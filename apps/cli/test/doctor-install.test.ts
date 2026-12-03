// 安装层直接喂上下文就能测：不设 HOME、不起整条 ans doctor。
//
// 这里钉的是四行的名字和顺序，以及三种版本判断（满足 / 低于 / 认不出）和
// bin 齐不齐；行怎么渲染、退出码怎么算仍归 diagnostics 和命令层，不在这里重复。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProductIdentity } from "../src/build-identity.js";
import { produceInstall } from "../src/commands/doctor/install.js";
import { PRODUCT_COMMANDS } from "../src/install-layout.js";

function identityAt(packageRoot: string, buildId: string | null = null): ProductIdentity {
  return { packageRoot, packageName: "@anysearch-cli/cli", info: null, buildId, source: "checkout" };
}

function withEngines(packageRoot: string, floor: string | null): void {
  const body = floor === null ? {} : { engines: { node: floor } };
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify(body));
}

function withPath<T>(value: string, run: () => T): T {
  const before = process.env.PATH;
  process.env.PATH = value;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
  }
}

test("produceInstall: 四行顺序固定，全部属于安装层、都是离线检查", () => {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  try {
    withEngines(root, ">=1.0.0");
    const entries = withPath("", () => produceInstall({ identity: identityAt(root), env: process.env }));

    assert.deepEqual(entries.map((entry) => entry.name), ["版本", "安装位置", "运行时 Node", "完整产品的 bin"]);
    assert.deepEqual(entries.map((entry) => entry.layer), ["install", "install", "install", "install"]);
    assert.deepEqual(entries.map((entry) => entry.mode), ["offline", "offline", "offline", "offline"]);
    assert.equal(entries[1]?.detail, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceInstall: 版本看 buildId，没打标就报未检查", () => {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  try {
    withEngines(root, ">=1.0.0");
    const unstamped = produceInstall({ identity: identityAt(root), env: process.env })[0];
    const stamped = produceInstall({ identity: identityAt(root, "1.2.3+abc12345"), env: process.env })[0];

    assert.equal(unstamped?.state, "unchecked");
    assert.equal(stamped?.state, "ready");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceInstall: 运行时 Node 分满足、低于、认不出三种说法", () => {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  try {
    withEngines(root, ">=1.0.0");
    const meets = produceInstall({ identity: identityAt(root), env: process.env })[2];
    assert.equal(meets?.state, "ready");
    assert.equal(meets?.detail, `${process.versions.node}，满足 >=1.0.0`);

    withEngines(root, ">=999.0.0");
    const below = produceInstall({ identity: identityAt(root), env: process.env })[2];
    assert.equal(below?.state, "failed");
    assert.equal(below?.detail, `${process.versions.node}，低于包要求的 >=999.0.0`);

    withEngines(root, "^20.0.0");
    const unreadable = produceInstall({ identity: identityAt(root), env: process.env })[2];
    assert.equal(unreadable?.state, "unchecked");
    assert.equal(unreadable?.detail, `当前 ${process.versions.node}，包里的 engines.node 写法认不出来：^20.0.0`);

    rmSync(join(root, "package.json"));
    const absent = produceInstall({ identity: identityAt(root), env: process.env })[2];
    assert.equal(absent?.state, "unchecked");
    assert.equal(absent?.detail, `当前 ${process.versions.node}，包里没有 engines.node，核对不了下限`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("produceInstall: 完整产品的 bin 全在 PATH 上才算可用，缺哪个就点名哪个", () => {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  const bins = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  try {
    withEngines(root, ">=1.0.0");
    const binDir = join(bins, "bin");
    mkdirSync(binDir);

    for (const bin of PRODUCT_COMMANDS) writeFileSync(join(binDir, bin), "");
    const complete = withPath(binDir, () => produceInstall({ identity: identityAt(root), env: process.env })[3]);
    assert.equal(complete?.state, "ready");
    assert.equal(complete?.detail, `${PRODUCT_COMMANDS.length} 个都在 PATH 上`);

    const missing = PRODUCT_COMMANDS.slice(0, 2);
    for (const bin of missing) rmSync(join(binDir, bin));
    const partial = withPath(binDir, () => produceInstall({ identity: identityAt(root), env: process.env })[3]);
    assert.equal(partial?.state, "unconfigured");
    assert.match(partial?.detail ?? "", new RegExp(`PATH 上缺 ${missing.join(", ")}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});

test("produceInstall: bin 检测只认注入的 env.PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  const bins = mkdtempSync(join(tmpdir(), "ans-doctor-install-"));
  try {
    withEngines(root, ">=1.0.0");
    const binDir = join(bins, "bin");
    const otherDir = join(bins, "other");
    mkdirSync(binDir);
    mkdirSync(otherDir);
    for (const bin of PRODUCT_COMMANDS) writeFileSync(join(binDir, bin), "");

    const injected = withPath(otherDir, () => produceInstall({
      identity: identityAt(root),
      env: { PATH: binDir },
    })[3]);
    assert.equal(injected?.state, "ready", "process.env.PATH 指向别处也只看注入的 PATH");

    const absent = withPath(binDir, () => produceInstall({
      identity: identityAt(root),
      env: {},
    })[3]);
    assert.equal(absent?.state, "unconfigured", "注入 env 没有 PATH 时不借用 process.env.PATH");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});
