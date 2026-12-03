// 「为什么是这个动作」的机器枚举，七个值冻结（--json 契约）。
// modified 也包含「认得出本工具但没有写入记录」（可能是你手写的同名条目）；
// note 只给人看，不算契约；加一个值就是契约变更。

export const HOST_REASONS = [
  "foreign",
  "modified",
  "mixed-group",
  "duplicate",
  "unreadable",
  "syntax-error",
  "parent-not-table",
] as const;

export type HostReason = (typeof HOST_REASONS)[number];
