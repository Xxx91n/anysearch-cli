// Exa 免费额度搜索适配器：没配 key 时走这里，一条 POST 到 mcp.exa.ai，
// 不握手、不带凭据。解析 exa-free-arm.ts 共享传输拿回的 text 块，读页解析在
// exa-fetch.ts。回包形状、限速和已知失败：providers/exa/README.md 的
// 「回复形状」「已知异常」。

import type { Mode, NormalizedResult, ProviderEnvelope, SearchProvider, SearchRequest } from "../contract";
import { PROVIDER_FACTS } from "./provider-facts";
import { callExaMcpTool, exaMcpError } from "./exa-free-arm";

const FREE_ARM = PROVIDER_FACTS.exa.freeArm;

// 成功正文是一条 text 里按记录拼的文本块：Title / URL / Published / Author / Highlights，
// 一条记录一个结果。缺 Title 的记录回落到 url；没有 URL 的记录丢掉；Published 的 N/A 算没有。
type TextRecord = { title?: string; url?: string; published?: string; highlights: string[] };

const FIELD = /^(Title|URL|Published|Author|Highlights):[ \t]*(.*)$/;

// Design: 记录间的 `\n\n---\n\n` 只在下一条记录开始时从尾部剥掉，不全局按
// `---` 切分 — 正文里的 markdown 水平线要保留，最后一条记录不清理。
function trimRecordTail(record: TextRecord): void {
  const lines = record.highlights;
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  if (lines.length > 0 && lines[lines.length - 1]!.trim() === "---") lines.pop();
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
}

// 正文里换行、空行都可能有（Highlights 是 markdown），所以不能按空行切记录：
// 抬头是一串连续的字段行，Highlights 之后才是正文。正文里再见到一个像抬头的行
// （Title 后面跟 URL/Published/Author/Highlights 之一，或者没写 Title 时 URL 后面跟
// 那三个之一），就是下一条记录开始了。正文里引用一句「Title: ...」不会被当成新记录。
function parseSearchText(text: string): NormalizedResult[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const records: TextRecord[] = [];
  let current: TextRecord | undefined;
  let inBody = false;
  let sawField = false;

  const begin = () => {
    current = { highlights: [] };
    records.push(current);
    inBody = false;
    sawField = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const field = FIELD.exec(line);
    if (inBody) {
      // 下一条记录也要有抬头的样子：Title 后面得跟 URL/Published/Author/Highlights 之一，
      // 或者（没写 Title 时）URL 后面跟 Published/Author/Highlights。正文里引用一句
      // 「Title: ...」不会被当成新记录。
      const next = lines[i + 1] ?? "";
      const startsNext =
        field !== null &&
        ((field[1] === "Title" && /^(URL|Published|Author|Highlights):/.test(next)) ||
          (field[1] === "URL" && /^(Published|Author|Highlights):/.test(next)));
      if (!startsNext) {
        current!.highlights.push(line);
        continue;
      }
      trimRecordTail(current!);
      current = undefined;
      inBody = false;
      sawField = false;
    }
    if (!field) {
      // 抬头被一行普通内容打断：这条记录没写 Highlights，剩下的按正文算。
      if (current) {
        inBody = true;
        current.highlights.push(line);
      }
      continue;
    }
    // 抬头还没读完就又见到 Title（或第二个 URL）：上一条没写 Highlights，新的一条开始了。
    const restart =
      field[1] === "Title" ? sawField : field[1] === "URL" && current?.url !== undefined;
    if (restart) begin();
    if (!current) begin();
    sawField = true;
    switch (field[1]) {
      case "Title": current!.title = field[2]; break;
      case "URL": current!.url = field[2]; break;
      case "Published": current!.published = field[2]; break;
      case "Author": break;
      case "Highlights":
        inBody = true;
        // 服务端把正文写在下一行；万一哪天跟着冒号写在同一行，也别把它丢了。
        if (field[2].trim()) current!.highlights.push(field[2]);
        break;
    }
  }

  const results: NormalizedResult[] = [];
  for (const record of records) {
    const url = cleanField(record.url);
    if (!url) continue;
    const published = cleanField(record.published);
    results.push({
      url,
      title: cleanField(record.title) ?? url,
      snippet: record.highlights.join("\n").trim().slice(0, 500),
      source: PROVIDER_FACTS.exa.id,
      ...(published ? { publishedAt: published } : {}),
    });
  }
  return results;
}

// 上游缺字段时写的是字面量 N/A，不是省略，也不是空串。
function cleanField(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "N/A" ? trimmed : undefined;
}

export class ExaMcpProvider implements SearchProvider {
  readonly id = PROVIDER_FACTS.exa.id;
  readonly modes: readonly Mode[] = FREE_ARM.modes;
  readonly domainFilterSupported = FREE_ARM.domainFilterSupported;
  readonly verticalDomainSupported = FREE_ARM.verticalDomainSupported;
  async search(req: SearchRequest, signal: AbortSignal): Promise<ProviderEnvelope> {
    const start = Date.now();
    // Design: 只发 query 和 numResults — objective 线上 schema 标 required 但服务端
    // 不强制，传了才校验 1..4096 字符；本仓没有调用方能给出有意义的 objective，不发。
    // numResults > 100 原样透传，上游回 400 isError，分类器归 permanent-protocol，不在这里夹取。
    const reply = await callExaMcpTool(
      "web_search_exa",
      { query: req.query, numResults: req.maxResults ?? 10 },
      signal,
    );
    if (reply.isError) throw exaMcpError(reply.text);

    return {
      provider: this.id,
      results: parseSearchText(reply.text),
      answers: [],
      elapsedMs: Date.now() - start,
      usage: undefined,
    };
  }
}
