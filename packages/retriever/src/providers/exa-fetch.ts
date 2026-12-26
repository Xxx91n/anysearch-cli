// Exa's page-read arm.
//
// With a key: exa-js `getContents` on the paid REST endpoint; the REST
// text.maxCharacters cap is 1,000,000 and this repo clamps to 100k.
// Without one: a free-quota `web_fetch_exa` MCP call per batch; the live default
// is 20000, and one call returns about 40,000 bytes of page text split evenly
// across its URLs. We still send 100k, so the live cap is what we get.
// The model's copy is cut again.

import Exa from "exa-js";
import { classifyProviderError, type ProviderErrorClass } from "../contract";
import { FETCH_EMPTY_BODY_MESSAGE, FETCH_PAGE_MAX_CHARS, fetchIdentity, mapReading, oneLineFault, pageFault, type FetchEnvelope, type FetchFailure, type FetchPage, type FetchProvider, type FetchRequest } from "../fetch-contract";
import { sameHostname } from "../content-trust";
import { parseWebUrl } from "../url-identity";
import { callExaMcpTool, exaMcpError } from "./exa-free-arm";
import { PROVIDER_FACTS } from "./provider-facts";

export interface ExaContentsOptions {
  text: { maxCharacters: number };
  filterEmptyResults: boolean;
}

export interface ExaContentsResult {
  url?: unknown;
  title?: unknown;
  text?: unknown;
}

/** The one exa-js call this adapter needs; a test passes its own object. */
export interface ExaContentsClient {
  getContents(
    urls: string[],
    options: ExaContentsOptions,
    requestOptions?: { signal?: AbortSignal },
  ): Promise<{ results?: ExaContentsResult[] }>;
}

interface Reading {
  pages: FetchPage[];
  failures: FetchFailure[];
}

function readingEnvelope(provider: string, reading: Reading): FetchEnvelope {
  return { provider, pages: reading.pages, failures: reading.failures };
}

function isRedirectTo(wanted: URL, got: URL): boolean {
  return sameHostname(wanted.hostname, got.hostname)
    && wanted.pathname.replace(/\/+$/, "") === got.pathname.replace(/\/+$/, "")
    && wanted.search === got.search;
}

/**
 * Turn one batch reply into pages and failures against the requested list.
 * A URL with text is a page; an empty or missing one is a page-level failure.
 */
function matchPaidReading(
  requested: string[],
  results: ExaContentsResult[],
): Reading {
  const byIdentity = new Map<string, { url: string; title: string; text: string }>();
  for (const result of results) {
    const url = typeof result?.url === "string" ? result.url.trim() : "";
    if (!url) continue;
    const identity = fetchIdentity(url);
    const text = typeof result?.text === "string" ? result.text : "";
    const title = typeof result?.title === "string" ? result.title.trim() : "";
    if (!text.trim()) continue;
    byIdentity.set(identity, { url, title, text });
  }

  const pages: FetchPage[] = [...byIdentity.values()].map((hit) => ({
    url: hit.url,
    text: hit.text,
    ...(hit.title ? { title: hit.title } : {}),
  }));
  // Exa returns the landing page URL after a redirect; with one requested URL
  // and one non-empty result the mapping is unambiguous.
  if (requested.length === 1 && results.length === 1 && pages.length === 1) {
    const wanted = fetchIdentity(requested[0]!);
    const returned = fetchIdentity(pages[0]!.url);
    if (returned !== wanted) {
      const wantedUrl = parseWebUrl(requested[0]!);
      const returnedUrl = parseWebUrl(pages[0]!.url);
      if (!wantedUrl || !returnedUrl || !isRedirectTo(wantedUrl, returnedUrl)) {
        pages.length = 0; // a cross-host or unparseable landing page is not the requested text
      } else {
        pages[0] = { ...pages[0]!, url: requested[0]! };
      }
    }
  }
  return mapReading(requested, pages, (url) =>
    pageFault(url, FETCH_EMPTY_BODY_MESSAGE));
}

function failureFromMessage(url: string, message: string): FetchFailure {
  const classified: ProviderErrorClass = /CRAWL_(?:ACCESS_DENIED|FORBIDDEN)\b/i.test(message)
    ? "permanent-auth"
    : classifyProviderError(message);
  return {
    url,
    errorClass: classified,
    message: oneLineFault(message, 200) || undefined,
    // Only an explicit "this page cannot exist" code is final. Everything else,
    // including CRAWL_UNKNOWN_ERROR and CRAWL_UNSUPPORTED_CONTENT, is worth
    // trying on another arm: this arm cannot read a PDF, but the next one may.
    // An access fault is not decided here — the class above makes the tool
    // retire this arm and hand the page on.
    retryable: !/CRAWL_(?:NOT_FOUND|INVALID_URL|BAD_REQUEST)\b/i.test(message),
  };
}

const HEADER_META = /^(?:Published|Author):/;
const CONTINUATION_NOTE = /^\[Showing characters \d+ to \d+\. Call web_fetch_exa with this URL and offset=\d+ to read more\.\]$/;
const PAST_END_NOTE = /^\[Offset \d+ is past the end of this page, which has \d+ characters\.\]$/;
const ALL_FAILED_PREFIX = /^\s*Error fetching URL\(s\):\s*/i;

function isTrailingNote(line: string): boolean {
  const trimmed = line.trim();
  return CONTINUATION_NOTE.test(trimmed) || PAST_END_NOTE.test(trimmed);
}

// Design: 续读 note 和 past-end note 只剥文档末尾 — 正文中间同样的文本可能是页面内容；
// past-end note 剥完为空时按空正文失败处理，不能把 note 存成正文。
function cleanBody(lines: string[], from: number, end: number): string {
  let last = end;
  while (last > from && !lines[last - 1]!.trim()) last--;
  while (last > from && isTrailingNote(lines[last - 1]!)) {
    last--;
    while (last > from && !lines[last - 1]!.trim()) last--;
  }
  return lines.slice(from, last).join("\n").trim();
}

function parseAllFailedEntries(text: string): Array<{ url: string; code: string }> | undefined {
  const normalized = text.replace(/\r\n?/g, "\n");
  const match = ALL_FAILED_PREFIX.exec(normalized);
  if (!match) return undefined;
  const entries: Array<{ url: string; code: string }> = [];
  for (const part of normalized.slice(match[0].length).split(/\r?\n|;\s+/)) {
    const item = part.trim();
    if (!item) continue;
    const sep = item.indexOf(": ");
    if (sep <= 0) continue;
    const url = item.slice(0, sep).trim();
    const code = item.slice(sep + 2).trim();
    const parsed = /^https?:\/\//i.test(url) ? parseWebUrl(url) : null;
    if (!parsed || !parsed.hostname || !code) continue;
    entries.push({ url, code });
  }
  return entries.length > 0 ? entries : undefined;
}

// 只认按 fetchIdentity 对上的 key；没对上就按空正文失败。
function failureForUrl(url: string, errorByUrl: Map<string, string>): FetchFailure {
  const error = errorByUrl.get(fetchIdentity(url));
  return error !== undefined ? failureFromMessage(url, error) : pageFault(url, FETCH_EMPTY_BODY_MESSAGE);
}

/**
 * The free arm returns one text block for the whole batch:
 *
 *     # Page title
 *     URL: https://example.com/page
 *
 *     body...
 *
 * A failed URL is an `Error fetching <url>: CODE` line after the documents.
 * A requested URL keeps its last `#` + `URL:` occurrence; any other such
 * heading starts a document only when the previous line is blank. A body line
 * that looks the same is kept. Only the last document's trailing error lines
 * are removed; errors after earlier documents stay in their body.
 *
 * An all-failed `Error fetching URL(s): …` reply is parsed into per-URL
 * failures. The provider passes `isError`: false skips that branch, true
 * requires it (any other isError text yields an empty reading so the caller
 * throws), and omitted still recognizes it for direct parser use.
 */
export function parseExaFetchReply(text: string, requested: string[], isError?: boolean): Reading {
  // 身份口径和 mapReading 一致（尾斜杠也折）：上游正文里回 /a/ 时别当没读到。
  const requestedSet = new Set(requested.map(fetchIdentity));

  // Design: 全失败 isError 的 `Error fetching URL(s): …` 按逐 URL 失败处理 — 不让
  // Exa 整家退场，后续批次还能用；CRAWL_FORBIDDEN / CRAWL_ACCESS_DENIED 仍归
  // permanent-auth 退场。
  if (isError !== false) {
    const allFailed = parseAllFailedEntries(text);
    if (allFailed) {
      const errorByUrl = new Map<string, string>();
      for (const entry of allFailed) {
        const identity = fetchIdentity(entry.url);
        if (requestedSet.has(identity)) errorByUrl.set(identity, entry.code);
      }
      return mapReading(requested, [], (url) => failureForUrl(url, errorByUrl));
    }
    if (isError === true) return { pages: [], failures: [] };
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  const rawStarts: Array<{ heading: number; urlLine: number; url: string; title: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^#\s+/.test(lines[i]!)) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trim()) j++;
    const match = j < lines.length ? /^URL:\s*(\S+)\s*$/.exec(lines[j]!) : null;
    if (!match) continue;
    rawStarts.push({
      heading: i,
      urlLine: j,
      url: match[1]!,
      title: lines[i]!.replace(/^#\s+/, "").trim(),
    });
  }
  // Same requested URL: keep the last occurrence. Any other `#` heading
  // starts a document only when the preceding line is blank.
  const lastRequested = new Map<string, number>();
  rawStarts.forEach((start, index) => {
    const identity = fetchIdentity(start.url);
    if (requestedSet.has(identity)) lastRequested.set(identity, index);
  });
  const boundaries = rawStarts.filter((start, index) => {
    const identity = fetchIdentity(start.url);
    if (requestedSet.has(identity)) return lastRequested.get(identity) === index;
    return start.heading === 0 || !lines[start.heading - 1]!.trim();
  });
  const docs = boundaries.map((start, index) => {
    const next = boundaries[index + 1];
    const end = next ? next.heading : lines.length;
    // Design: Published/Author 只在紧跟 URL: 的文档头部跳过 — 正文里同样的行是页面内容，必须保留。
    let bodyFrom = start.urlLine + 1;
    while (bodyFrom < end && HEADER_META.test(lines[bodyFrom]!)) bodyFrom++;
    return {
      url: start.url,
      title: start.title,
      bodyFrom,
      end,
    };
  });

  const errorByUrl = new Map<string, string>();
  const upstreamError = /^\s*Error fetching\s+(\S+):\s*(.*)$/i;
  const takeTrailingErrors = (from: number, end: number): number => {
    let cut = end;
    let i = end - 1;
    while (i >= from) {
      const line = lines[i]!;
      if (!line.trim()) { i--; continue; }
      const match = upstreamError.exec(line);
      if (!match) break;
      const identity = fetchIdentity(match[1]!);
      if (!requestedSet.has(identity)) break;
      errorByUrl.set(identity, match[2] ?? "");
      cut = i;
      i--;
    }
    return cut;
  };

  const last = docs[docs.length - 1];
  if (last) last.end = takeTrailingErrors(last.bodyFrom, last.end);
  else takeTrailingErrors(0, lines.length);

  const pages: FetchPage[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    const identity = fetchIdentity(doc.url);
    if (!requestedSet.has(identity) || seen.has(identity)) continue;
    seen.add(identity);
    const body = cleanBody(lines, doc.bodyFrom, doc.end);
    if (!body) continue;
    pages.push({ url: doc.url, text: body, ...(doc.title ? { title: doc.title } : {}) });
  }

  // A single URL may redirect to a landing page; one document is enough to
  // map it, even with a short preface before the heading.
  if (requested.length === 1 && pages.length === 0 && errorByUrl.size === 0) {
    const redirect = docs.length === 1 ? docs[0] : undefined;
    if (redirect) {
      const wanted = parseWebUrl(requested[0]!);
      const got = parseWebUrl(redirect.url);
      if (wanted && got && isRedirectTo(wanted, got)) {
        const body = cleanBody(lines, redirect.bodyFrom, redirect.end);
        if (body) {
          pages.push({ url: requested[0]!, text: body, ...(redirect.title ? { title: redirect.title } : {}) });
        }
      }
    } else if (docs.length === 0) {
      const nonEmpty = lines.filter((line) => line.trim());
      const allErrors = nonEmpty.every((line) => upstreamError.test(line));
      const bodyLines = nonEmpty.filter((line) => {
        const match = upstreamError.exec(line);
        return !match || !requestedSet.has(fetchIdentity(match[1]!));
      });
      const body = cleanBody(bodyLines, 0, bodyLines.length);
      if (body && !allErrors && bodyLines.length >= 3) pages.push({ url: requested[0]!, text: body });
    }
  }

  return mapReading(requested, pages, (url) => failureForUrl(url, errorByUrl));
}

export class ExaFetchProvider implements FetchProvider {
  readonly id = PROVIDER_FACTS.exa.id;
  readonly maxUrlsPerCall = PROVIDER_FACTS.exa.fetchMaxUrlsPerCall;
  private readonly paid?: ExaContentsClient;

  constructor(paid?: ExaContentsClient) {
    this.paid = paid;
  }

  async fetch(req: FetchRequest, signal: AbortSignal): Promise<FetchEnvelope> {
    const maxCharacters = Math.min(FETCH_PAGE_MAX_CHARS, Math.max(1, req.maxCharacters));
    if (this.paid) return this.fetchPaid(req, maxCharacters, signal);
    return this.fetchFree(req, maxCharacters, signal);
  }

  private async fetchPaid(req: FetchRequest, maxCharacters: number, signal: AbortSignal): Promise<FetchEnvelope> {
    const response = await this.paid!.getContents(
      req.urls,
      {
        text: { maxCharacters },
        // Keep empty pages visible as failures instead of silently dropping
        // them, which would make "the page had no text" look like "not asked".
        filterEmptyResults: false,
      },
      { signal },
    );
    if (!Array.isArray(response?.results)) {
      throw new Error("Exa contents: malformed response.results is not an array");
    }
    const reading = matchPaidReading(req.urls, response.results);
    return readingEnvelope(this.id, reading);
  }

  private async fetchFree(req: FetchRequest, maxCharacters: number, signal: AbortSignal): Promise<FetchEnvelope> {
    // Design: maxCharacters 继续请求 100,000（跨家统一归档上限）— 线上免费臂单次
    // 约 40,000 bytes 按 URL 均分；offset 不接，续读 note 只剥掉不当正文。
    const reply = await callExaMcpTool(
      "web_fetch_exa",
      { urls: req.urls, maxCharacters },
      signal,
    );
    const reading = parseExaFetchReply(reply.text, req.urls, reply.isError);
    if (reply.isError && reading.failures.length === 0) throw exaMcpError(reply.text);
    const pages = reading.pages.map((page) => ({ ...page, text: page.text.slice(0, maxCharacters) }));
    return readingEnvelope(this.id, { ...reading, pages });
  }
}

/**
 * The factory mirrors `createExaProvider`: only the value handed in decides the
 * arm. It never reads EXA_API_KEY itself — the composition root resolved that
 * once and passes the value in.
 */
export function createExaFetchProvider(apiKey?: string): FetchProvider {
  const key = apiKey?.trim();
  if (!key) return new ExaFetchProvider();
  const client = new Exa(key);
  return new ExaFetchProvider({
    getContents: (urls, options, requestOptions) => client.getContents(urls, options, requestOptions),
  });
}
