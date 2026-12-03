// 四层的执行器：按给定顺序逐层跑，一层崩了只丢这一层。
//
// Design: 一层一个 try——抛了只把这一层换成一条「未检查」，别的层照常出结果。
// 崩掉不算「失败」：失败是查过、确实坏了，崩了是我们什么都不知道。
// 崩掉那行的名字由调用方给，得说清是哪一层没查成。

import { crashedEntry, type DiagEntry, type DiagLayer } from "../../diagnostics";
import { errorText } from "../../error-text";

/** 一层：产出的行都归这一层；produce 抛了只丢这一层。 */
export interface DoctorLayer<Ctx> {
  layer: DiagLayer;
  /** 整层崩掉时那条「未检查」行的名字。 */
  crashName: string;
  produce: (ctx: Ctx) => DiagEntry[] | Promise<DiagEntry[]>;
}

export async function collectLayers<Ctx>(
  layers: readonly DoctorLayer<Ctx>[],
  ctx: Ctx,
): Promise<DiagEntry[]> {
  const entries: DiagEntry[] = [];
  for (const layer of layers) {
    try {
      entries.push(...(await layer.produce(ctx)));
    } catch (error) {
      entries.push(crashedEntry(layer.layer, layer.crashName, "检查自己出错，没得出结论：" + errorText(error).slice(0, 160)));
    }
  }
  return entries;
}
