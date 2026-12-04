// 分层诊断的统一说法：一条结果只属于一层（安装 / 能力 / 宿主 / 数据），只取四种状态之一。
// ready 是查过、好的；unconfigured 是还没配或本来不需要配（合法的空，不是坏）；
// unchecked 是没能查或没去查，不冒充通过；failed 是查过、确实坏了。
// mode 只说这条是离线检查（offline）还是真实调用（live），离线通过不等于真实通过。
// 退出码：有 failed 是 1；--strict 下还有 unchecked 是 5；否则 0。unconfigured 不抬退出码。
// Design: doctor 只翻译，不自己定规则——验证结论的 ok / failed / 没跑映成
// ready / failed / unchecked；checks 不参与恢复判定，四态和退码政策不因验证层改动。
// Design: 每条状态由看见情况的那条检查当场定；层和报告只统计、不改写。

import type { UndetectableClass } from "@anysearch-cli/retriever/providers";

export type DiagLayer = "install" | "capability" | "host" | "data";
export type DiagState = "ready" | "unconfigured" | "unchecked" | "failed";
export type DiagMode = "offline" | "live";

export interface DiagEntry {
  layer: DiagLayer;
  name: string;
  state: DiagState;
  mode: DiagMode;
  detail?: string;
  /** 这条是检查自己崩了留下的，不是真实检查结果；JSON 消费方靠它认崩溃，别去匹配文案。 */
  crashed?: true;
  /** 这一项验不到什么（免费面天生验不全），只写在 --live 的「信息源」行上。 */
  undetectable?: UndetectableClass[];
}

export interface DiagSummary {
  ready: number;
  unconfigured: number;
  unchecked: number;
  failed: number;
}

export interface DiagJson {
  product: string;
  version: string;
  generatedAt: string;
  strict: boolean;
  summary: DiagSummary;
  exitCode: number;
  layers: Array<{ layer: DiagLayer; label: string; entries: DiagEntry[] }>;
}

const LAYER_ORDER: DiagLayer[] = ["install", "capability", "host", "data"];

const LAYER_LABELS: Record<DiagLayer, string> = {
  install: "安装",
  capability: "能力",
  host: "宿主",
  data: "数据",
};

const STATE_LABELS: Record<DiagState, string> = {
  ready: "OK",
  unconfigured: "未配置",
  unchecked: "未检查",
  failed: "失败",
};

const MODE_LABELS: Record<DiagMode, string> = {
  offline: "离线",
  live: "实测",
};

/**
 * 检查自己崩了：记「未检查」并写明原因。失败是「查过，确实坏了」，崩了是我们什么都不知道。
 * Design: 崩掉那行一律标离线——它没跑完，不能声称做过真实调用。
 */
export function crashedEntry(layer: DiagLayer, name: string, reason: string): DiagEntry {
  return { layer, name, state: "unchecked", mode: "offline", detail: reason, crashed: true };
}

/** 整层崩掉时的那条：名字由层自己拼，调用方不再手写一遍层名。 */
export function crashedLayerEntry(layer: DiagLayer, reason: string): DiagEntry {
  return crashedEntry(layer, `${LAYER_LABELS[layer]}层检查`, reason);
}

export class DiagReport {
  readonly entries: DiagEntry[] = [];

  constructor(
    readonly product: string,
    readonly version: string,
  ) {}

  add(entry: DiagEntry): void {
    this.entries.push(entry);
  }

  summary(): DiagSummary {
    const out: DiagSummary = { ready: 0, unconfigured: 0, unchecked: 0, failed: 0 };
    for (const entry of this.entries) out[entry.state]++;
    return out;
  }

  exitCode(strict: boolean): number {
    const summary = this.summary();
    if (summary.failed > 0) return 1;
    if (strict && summary.unchecked > 0) return 5;
    return 0;
  }

  /** 文字版：按层分组，逐条打印。strict 决定汇总下面那句按哪个模式说退出码。 */
  render(strict = false): string[] {
    const lines: string[] = [];
    for (const layer of LAYER_ORDER) {
      const entries = this.entries.filter((entry) => entry.layer === layer);
      if (entries.length === 0) continue;
      lines.push(`[${LAYER_LABELS[layer]}]`);
      for (const entry of entries) {
        const head = `  [${STATE_LABELS[entry.state]}] ${entry.name}`;
        const tail = entry.detail ? `${head}：${entry.detail}` : head;
        lines.push(`${tail}（${MODE_LABELS[entry.mode]}）`);
      }
    }
    const summary = this.summary();
    lines.push(
      `汇总：${summary.ready} 可用 · ${summary.unconfigured} 未配置 · ${summary.unchecked} 未检查 · ${summary.failed} 失败`,
    );
    lines.push(
      strict
        ? "未配置和未检查都不算通过；失败退 1，--strict 下未检查也退 5。"
        : "未配置和未检查都不算通过；只有失败会让退出码变成 1。",
    );
    return lines;
  }

  toJson(strict: boolean): DiagJson {
    return {
      product: this.product,
      version: this.version,
      generatedAt: new Date().toISOString(),
      strict,
      summary: this.summary(),
      exitCode: this.exitCode(strict),
      layers: LAYER_ORDER.map((layer) => ({
        layer,
        label: LAYER_LABELS[layer],
        entries: this.entries.filter((entry) => entry.layer === layer),
      })),
    };
  }
}
