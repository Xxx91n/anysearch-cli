// 「一层崩了只丢这一层」钉在 collectLayers 这条缝上：不用造假 HOME，也不用让真的
// 某一层去抛；直接给一个会抛的 producer，看别的层还在不在、崩掉的那条算不算失败。
// 行怎么渲染、退出码怎么算仍归 diagnostics，这里只借它验状态怎么影响退码。

import { test } from "node:test";
import assert from "node:assert/strict";
import { collectLayers, type DoctorLayer } from "../src/commands/doctor/layers.js";
import { DiagReport, type DiagEntry, type DiagLayer } from "../src/diagnostics.js";

function ready(layer: DiagLayer, name: string): DiagEntry {
  return { layer, name, state: "ready", mode: "offline" };
}

function boom(): never {
  throw new Error("库路径炸了");
}

function layersOf(...items: Array<{ layer: DiagLayer; produce: DoctorLayer<undefined>["produce"] }>): DoctorLayer<undefined>[] {
  return items.map((item) => ({ layer: item.layer, produce: item.produce }));
}

test("collectLayers：一层抛了只丢这一层，其余层照常出结果", async () => {
  const entries = await collectLayers(
    layersOf(
      { layer: "install", produce: () => [ready("install", "版本")] },
      { layer: "data", produce: boom },
      { layer: "host", produce: async () => [ready("host", "宿主 claude 实际连接")] },
    ),
    undefined,
  );

  assert.deepEqual(entries.map((entry) => entry.name), ["版本", "数据层检查", "宿主 claude 实际连接"]);
  const crashed = entries[1]!;
  assert.equal(crashed.layer, "data");
  assert.equal(crashed.state, "unchecked", "崩了是没查成，不是查过坏了");
  assert.equal(crashed.mode, "offline");
  assert.equal(crashed.crashed, true, "JSON 消费方靠这个字段认崩溃，不靠文案");
  assert.match(crashed.detail ?? "", /检查自己出错，没得出结论：库路径炸了/);
});

test("collectLayers：崩掉那条按「未检查」算退码，不按「失败」算", async () => {
  const entries = await collectLayers(layersOf({ layer: "capability", produce: boom }), undefined);
  const report = new DiagReport("ans", "9.9.9");
  for (const entry of entries) report.add(entry);

  assert.equal(report.exitCode(false), 0, "默认不因为一层崩了退 1");
  assert.equal(report.exitCode(true), 5, "--strict 把未检查当 5");
});

test("collectLayers：每层都崩也各报一条，不串层也不吞行", async () => {
  const entries = await collectLayers(
    layersOf(
      { layer: "install", produce: boom },
      { layer: "capability", produce: boom },
      { layer: "host", produce: boom },
      { layer: "data", produce: boom },
    ),
    undefined,
  );

  assert.deepEqual(entries.map((entry) => entry.layer), ["install", "capability", "host", "data"]);
  assert.ok(entries.every((entry) => entry.state === "unchecked"));
});
