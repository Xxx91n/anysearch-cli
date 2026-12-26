// Tavily provider adapter (decision 3).
// atomcode research: @tavily/core 0.7.14 (0.7.x; package.json pins ^0.7.7, lockfile 0.7.14;
// npm latest is 1.1.0 as of 2026-11-12, upgrading is a separate effort),
// tavily() factory, search(query, opts), extract(urls, opts).
// NormalizedResult mapping: title/url direct, content->snippet, publishedDate->publishedAt, score preserved.

import { tavily } from "@tavily/core";
import type { SearchProvider, SearchRequest, NormalizedResult, ProviderEnvelope, Mode } from "../contract";
import { PROVIDER_FACTS } from "./provider-facts";

// Mode mapping: our modes -> Tavily searchDepth.
const MODE_DEPTH: Record<Mode, "basic" | "advanced" | "fast" | "ultra-fast"> = {
  fast: "fast",
  index: "basic",
  deep: "advanced",
  answer: "advanced",
};

export class TavilyProvider implements SearchProvider {
  readonly id = PROVIDER_FACTS.tavily.id;
  readonly modes: readonly Mode[] = PROVIDER_FACTS.tavily.modes;
  readonly domainFilterSupported = PROVIDER_FACTS.tavily.domainFilterSupported;
  readonly verticalDomainSupported = PROVIDER_FACTS.tavily.verticalDomainSupported;
  private client: ReturnType<typeof tavily>;

  constructor(apiKey?: string) {
    // atomcode research: tavily() factory, key falls back to TAVILY_API_KEY env, supports keyless.
    this.client = tavily(apiKey ? { apiKey } : {});
  }

  async search(req: SearchRequest, signal: AbortSignal): Promise<ProviderEnvelope> {
    const start = Date.now();
    const depth = MODE_DEPTH[req.mode] ?? "basic";
    // atomcode research: @tavily/core 0.7.x has no AbortSignal support in search options.
    // signal param accepted per contract but SDK doesn't forward it. SDK uses internal timeout.
    // atomcode research: maxResults 0-20, includeAnswer for answer mode.
    const res = await this.client.search(req.query, {
      searchDepth: depth,
      maxResults: req.maxResults ?? 10,
      includeAnswer: req.mode === "answer",
      includeRawContent: false,
      // The mode must travel with include_domains (alone it answers 400); the local filter
      // is the backstop. Design: send "restrict" rather than omit it — the request states
      // the filter it relies on instead of trusting an upstream default.
      ...(req.includeDomains?.length
        ? { includeDomains: req.includeDomains, includeDomainsMode: "restrict" }
        : {}),
      timeout: 60,
    });

    // Map Tavily results to NormalizedResult.
    const results: NormalizedResult[] = (res.results || []).map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.content.slice(0, 500), // ponytail: truncate to snippet size
      source: this.id,
      // Upstream only fills publishedDate when include_published_date: true or
      // topic: "news" is sent; this adapter sends neither, so it is usually undefined.
      publishedAt: r.publishedDate,
      extra: { score: r.score },
    }));

    const answers: string[] = [];
    if (res.answer) answers.push(res.answer);

    return {
      provider: this.id,
      results,
      answers,
      // Tavily reports response_time in seconds; the envelope carries milliseconds.
      // A missing, null or non-finite value falls back to the local wall clock
      // rather than becoming 0ms, which would read as an instant arm.
      elapsedMs:
        typeof res.responseTime === "number" && Number.isFinite(res.responseTime)
          ? Math.round(res.responseTime * 1000)
          : Date.now() - start,
      // Not an upstream limitation: the adapter does not send include_usage or map
      // response.usage. Wiring usage() belongs to #33.
      usage: undefined,
    };
  }

  // ponytail: no usage() — the adapter does not send include_usage or map response.usage;
  // the contract's usage?() is optional and belongs to #33. Upstream endpoints:
  // providers/tavily/README.md「## 端点」.
}
