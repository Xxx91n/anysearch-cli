// 补块向量的命令只在两处说起：数据层的积压说明，和能力层「embedding 包没装」那一行。
// Design: 写一份字面量，命令改名时两个层一起动；别让某一行还教人跑旧命令。

export const BACKFILL_COMMAND = "ans memory backfill-vectors";
