// #608: the fetch tool's external behavior. Real temporary SQLite store, fake
// fetch providers, no network. Pins the four gates, the two stop streaks, the
// page budget, run-level reuse, budget accounting, and full-body storage.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "@anysearch-cli/store";
import type { FetchEnvelope, FetchProvider, FetchRequest, FusedEnvelope } from "@anysearch-cli/retriever";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { createFetchTool, type FetchStorePort } from "../src/fetch-tool";
import { FETCH_LIMITS } from "../src/fetch-admission";
import { SearchSaturation, createSearchTool } from "../src/pi-runtime";
import type { RetrieverPort } from "../src/ports";
import type { BudgetLedgerPort } from "../src/ports";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

class FakeProvider implements FetchProvider {
  readonly id: string;
  readonly maxUrlsPerCall: number;
  readonly calls: string[][] = [];
  constructor(
    private readonly handler: (urls: string[], signal: AbortSignal) => FetchEnvelope | Promise<FetchEnvelope>,
    id = "exa",
    maxUrlsPerCall = 100,
  ) {
    this.id = id;
    this.maxUrlsPerCall = maxUrlsPerCall;
  }
  async fetch(req: FetchRequest, signal: AbortSignal): Promise<FetchEnvelope> {
    this.calls.push(req.urls);
    return this.handler(req.urls, signal);
  }
}

function pageEnvelope(urls: string[], text = "body"): FetchEnvelope {
  return {
    provider: "exa",
    pages: urls.map((url) => ({ url, title: "T " + url, text })),
    failures: [],
  };
}

type ToolResult = AgentToolResult;

interface OuterEnvelope {
  snippet: string;
  disposal: "accepted" | "stripped" | "skipped";
}

interface EnvelopeBody {
  pages: Array<{ url: string; text: string; provider: string; truncated: boolean; trust: string; finalUrlKnown: boolean }>;
  failures: Array<{ url: string; errorClass: string; retryable?: boolean }>;
  providers: Array<{ id: string; calls: number; pages: number }>;
  skipped: Array<{ url: string; reason: string }>;
  rejected: Array<{ handle: string; reason: string }>;
  pagesRead: number;
  pagesRemaining: number;
  notice?: string;
}

function rawText(result: ToolResult): string {
  return result.content.map((part) => part.type === "text" ? part.text : "").join("");
}

function outerEnvelope(result: ToolResult): OuterEnvelope {
  return JSON.parse(rawText(result)) as OuterEnvelope;
}

function envelope(result: ToolResult): EnvelopeBody {
  // The tool's own output: the outer content-trust envelope carries the
  // result JSON in `snippet`, the same shape the search tool returns.
  return JSON.parse(outerEnvelope(result).snippet) as EnvelopeBody;
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "ans-fetch-tool-"));
  const store = new SqliteSessionStore(join(workDir, "test.db"));
  try {
    const session = await store.createSession("chat");
    // The real store implements every optional #608 seam; the cast only names
    // that fact for the tool's narrower port.
    const fetchStore = store as unknown as FetchStorePort;

    const makeTool = (
      provider: FetchProvider,
      allow: string[] = [],
      deny: string[] = [],
      ledger?: BudgetLedgerPort,
      confirmTrust?: (request: { domain: string; urls: readonly string[] }, signal?: AbortSignal) => Promise<boolean | undefined>,
      storePort: FetchStorePort = fetchStore,
    ) =>
      createFetchTool({
        store: storePort,
        sessionId: session.id,
        providers: [provider],
        policy: () => ({ allow, deny }),
        ...(ledger ? { ledger, budgetId: session.id } : {}),
        ...(confirmTrust ? { confirmTrust } : {}),
      });

    const tickets = async (kind: "search" | "user", values: string[]) =>
      store.saveFetchTickets(session.id, kind, values);

    // ---- 1. search handle + user ticket -> full body stored, copy truncated --
    {
      // The real search tool is what issues the m: handle and its ticket.
      const searchEnvelope: FusedEnvelope = {
        results: [{
          url: "https://example.com/search-hit",
          title: "Search hit",
          snippet: "snippet",
          source: "exa",
        }],
        answers: [],
        metadata: {
          providersQueried: ["exa"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
        },
      };
      const retriever: RetrieverPort = { async search() { return searchEnvelope; } };
      const searchTool = createSearchTool(
        retriever, new SearchSaturation(), undefined, undefined, { store, sessionId: session.id }, true,
      );
      const searchResult = await searchTool.execute("s1", { query: "a page" });
      const searchEnvelopeOut = JSON.parse(rawText(searchResult)) as { snippet: string };
      const searchBody = JSON.parse(searchEnvelopeOut.snippet) as {
        results: Array<{ handle: string; archiveRowId: number }>;
      };
      const rowId = searchBody.results[0]!.archiveRowId;
      const handle = searchBody.results[0]!.handle;
      assert(handle === "m:" + rowId, "a search result carries its m: handle");
      assert(store.hasFetchTicket(session.id, "search", String(rowId)), "the search result also wrote its ticket");

      await tickets("user", ["example.com/user-pasted"]);

      const full = "x".repeat(6000);
      const provider = new FakeProvider(() => pageEnvelope(
        ["https://example.com/search-hit", "https://example.com/user-pasted"], full,
      ));
      const tool = makeTool(provider);
      assert(tool.name === "fetch", "tool is named fetch");
      assert(tool.executionMode === "sequential", "fetch executes sequentially");

      const result = await tool.execute("t1", {
        handles: [handle, "https://example.com/user-pasted"],
        maxCharacters: 100,
      });
      const body = envelope(result);
      assert(Object.keys(body).slice(0, 2).join(",") === "pagesRead,pagesRemaining",
        "the output contract puts the two budget counters ahead of the page bodies");
      assert(provider.calls.length === 1, "two handles go upstream in one batch");
      assert(body.pages.length === 2, "both handles return a page");
      assert(body.pages.every((p) => p.text.length === 100 && p.truncated === true),
        "the model copy is truncated to maxCharacters");
      assert(body.pages.every((p) => p.trust === "untrusted_web" && p.finalUrlKnown === false),
        "pages are untrusted and the final URL is unknown");
      assert(body.pagesRead === 2 && body.pagesRemaining === 8, "two new pages count against the 10-page budget");

      const stored = store.dbQuery<{ content: string; fetched: number }>(
        "SELECT content, fetched FROM retrieval_results WHERE session_id = ? AND url = 'example.com/search-hit'",
        session.id,
      )[0]!;
      assert(stored.content.length === 6000, "the archive keeps the full body");
      assert(stored.fetched === 1, "a fetched page sets fetched = 1");

      // Same URL in this run: no second upstream request, same pages.
      const again = await tool.execute("t2", {
        handles: [handle, "https://example.com/user-pasted"],
        maxCharacters: 100,
      });
      const againBody = envelope(again);
      assert(provider.calls.length === 1, "a reused URL does not call upstream again");
      assert(againBody.pages.length === 2, "a reused URL still returns its page");
      assert(againBody.pagesRead === 2, "reuse does not count another page");

      const zero = envelope(await tool.execute("t3", { handles: [handle], maxCharacters: 0 }));
      assert(zero.pages[0]!.text.length === 4000,
        "maxCharacters 0 falls back to the default instead of one character");
      const half = envelope(await tool.execute("t3b", { handles: [handle], maxCharacters: 0.5 }));
      assert(half.pages[0]!.text.length === 4000,
        "a fractional maxCharacters below 1 falls back to the default");
    }

    // ---- 2. forged / cross-session / invented handles are rejected in-band ---
    {
      const other = await store.createSession("chat");
      const otherIds = await store.saveResultsWithIds(other.id, [
        { url: "https://example.com/other-session", title: "Other", snippet: "s", source: "exa" },
      ]);
      const otherRow = otherIds[0] as number;
      const provider = new FakeProvider(() => pageEnvelope(["https://example.com/should-not-run"]));

      // Each refused batch gets its own tool: two denied batches in a row are
      // the soft-stop case, tested separately below.
      const cross = await makeTool(provider).execute("t3", { handles: ["m:" + otherRow] });
      assert(rawText(cross).includes("不在本会话"), "a cross-session m: handle is rejected");
      const invented = await makeTool(provider).execute("t4", { handles: ["https://example.com/invented"] });
      assert(rawText(invented).includes("不在本会话的搜索结果或用户消息里"),
        "a model-written URL is rejected with the next-step copy");
      const malformed = await makeTool(provider).execute("t5", { handles: ["m:abc"] });
      assert(rawText(malformed).includes("既不是 m:<行号>"), "a malformed m: handle is rejected");
      assert(provider.calls.length === 0, "no rejected handle reaches a provider");
    }

    // ---- 2b. a shared page body keeps working through a search handle ------
    {
      const owner = await store.createSession("chat");
      const ownerPage = await store.savePage(owner.id, {
        url: "https://example.com/shared-body",
        content: "SHARED BODY",
      });
      const sharedEnvelope: FusedEnvelope = {
        results: [{
          url: "https://example.com/shared-body",
          title: "Shared",
          snippet: "snippet",
          source: "exa",
        }],
        answers: [],
        metadata: {
          providersQueried: ["exa"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
        },
      };
      const searchTool = createSearchTool(
        { async search() { return sharedEnvelope; } },
        new SearchSaturation(),
        undefined,
        undefined,
        { store, sessionId: session.id },
        true,
      );
      const searchResult = await searchTool.execute("s2", { query: "shared" });
      const searchOut = JSON.parse(rawText(searchResult)) as { snippet: string };
      const searchBody = JSON.parse(searchOut.snippet) as {
        results: Array<{ handle: string; archiveRowId: number }>;
      };
      assert(searchBody.results[0]!.archiveRowId === ownerPage.id,
        "a search attaches to the shared page-body row");
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "SHARED BODY"));
      const result = await makeTool(provider).execute("t5b", {
        handles: [searchBody.results[0]!.handle],
      });
      const body = envelope(result);
      assert(provider.calls.length === 1 && body.pages.length === 1,
        "a session's own search ticket can read a shared body row");
      assert(body.pages[0]!.text.includes("SHARED BODY"),
        "the shared body reaches the model");
    }

    // ---- 2c. archived rows cannot be resurrected through an old handle ----
    {
      const ids = await store.saveResultsWithIds(session.id, [
        { url: "https://example.com/archived", title: "Archived", snippet: "s", source: "exa" },
      ]);
      const rowId = ids[0] as number;
      await tickets("search", [String(rowId)]);
      store.dbQuery("UPDATE retrieval_results SET archived = 1 WHERE id = ? RETURNING id", rowId);
      const provider = new FakeProvider(() => pageEnvelope(["https://example.com/archived"]));
      const result = await makeTool(provider).execute("t5c", { handles: ["m:" + rowId] });
      assert(rawText(result).includes("重新搜一次"), "an archived row turns its old handle stale");
      assert(provider.calls.length === 0, "an archived row is not fetched");
    }

    // ---- 2d. a user-typed http URL keeps its scheme on the wire ------------
    {
      await tickets("user", ["example.com/http-only", "http:example.com/http-only"]);
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "http body"));
      const result = await makeTool(provider).execute("t5d", {
        handles: ["http://example.com/http-only"],
      });
      assert(envelope(result).pages.length === 1, "an http-only user URL is readable");
      assert(provider.calls[0]?.[0] === "http://example.com/http-only",
        "the user's explicit http scheme is preserved");
    }

    // ---- 2d2. a user URL is sent as the user spelled it, not as the identity --
    {
      await tickets("user", ["example.com/raw-user-name"]);
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "body"));
      await makeTool(provider).execute("t5d2", { handles: ["https://www.example.com/raw-user-name"] });
      assert(provider.calls[0]?.[0] === "https://www.example.com/raw-user-name",
        "the request keeps the user's original host spelling");
    }

    // ---- 2e. an https ticket cannot be downgraded to http by the model ------
    {
      await tickets("user", ["example.com/https-only"]);
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "https body"));
      const result = await makeTool(provider).execute("t5e", {
        handles: ["http://example.com/https-only"],
      });
      assert(envelope(result).pages.length === 1, "an https ticket is readable");
      assert(provider.calls[0]?.[0] === "https://example.com/https-only",
        "the model cannot rewrite an https ticket to http");
    }

    // ---- 2f. an empty body is retryable, not cached forever ---------------
    {
      await tickets("user", ["example.com/retry-empty"]);
      let calls = 0;
      const provider = new FakeProvider((urls) => {
        calls++;
        return calls === 1
          ? { provider: "exa", pages: [], failures: urls.map((url) => ({ url, errorClass: "unknown", message: "empty body", retryable: true })) }
          : pageEnvelope(urls, "second try");
      });
      const tool = makeTool(provider);
      const first = await tool.execute("t5f", { handles: ["https://example.com/retry-empty"] });
      assert(first.isError === true, "the first empty read is a failure");
      const second = await tool.execute("t5g", { handles: ["https://example.com/retry-empty"] });
      assert(envelope(second).pages.length === 1 && provider.calls.length === 2,
        "a retryable empty body is not cached");
    }

    // ---- 2g2. a sanitized title also marks the envelope stripped -----------
    {
      await tickets("user", ["example.com/title"]);
      const provider = new FakeProvider((urls) => ({
        provider: "exa",
        pages: urls.map((url) => ({ url, title: "Title\u200BHere", text: "body" })),
        failures: [],
      }));
      const result = await makeTool(provider).execute("t5i", { handles: ["https://example.com/title"] });
      assert(outerEnvelope(result).disposal === "stripped", "a sanitized title is reported as stripped");
      assert(!rawText(result).includes("\u200B"), "the model never sees the raw title");
    }

    // ---- 2g. invisible characters mark the envelope stripped --------------
    {
      await tickets("user", ["example.com/invisible"]);
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "hello\u200Bworld"));
      const result = await makeTool(provider).execute("t5h", { handles: ["https://example.com/invisible"] });
      assert(outerEnvelope(result).disposal === "stripped",
        "a sanitized page body is reported as stripped");
    }

    // ---- 3. address / deny / allowlist / credential gates + partial success --
    {
      await tickets("user", [
        "blocked.example/page",
        "other.example/page",
        "allowed.example/secret?token=abc",
        "127.0.0.1/private",
        "allowed.example/ok",
        "allowed.example/page?token=sk-live-abcdefghijklmnop",
      ]);
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "ok body"));
      const gatedTool = () => makeTool(provider, ["allowed.example"], ["blocked.example"]);

      const denied = await gatedTool().execute("t6", { handles: ["https://blocked.example/page"] });
      assert(rawText(denied).includes("禁止列表"), "deny wins and is reported");
      const outside = await gatedTool().execute("t7", { handles: ["https://other.example/page"] });
      assert(rawText(outside).includes("白名单"), "a host outside the allowlist is reported");
      const secret = await gatedTool().execute("t8", { handles: ["https://allowed.example/secret?token=abc"] });
      assert(rawText(secret).includes("疑似密钥"), "a credential-shaped URL never goes upstream");
      const local = await gatedTool().execute("t9", { handles: ["http://127.0.0.1/private"] });
      assert(rawText(local).includes("只接受公网"), "a private address is rejected");
      assert(provider.calls.length === 0, "no refused URL reaches a provider");

      const partial = await gatedTool().execute("t10", {
        handles: ["https://allowed.example/ok", "https://blocked.example/page"],
      });
      const body = envelope(partial);
      assert(body.pages.length === 1, "a mixed batch allows its good handle");
      assert(body.rejected.length === 1 && body.rejected[0].reason === "denied",
        "the bad handle is reported in the same result");
      assert(partial.isError !== true, "partial success is not a tool error");

      const withSecret = await gatedTool().execute("t10b", {
        handles: ["https://allowed.example/ok", "https://allowed.example/page?token=sk-live-abcdefghijklmnop"],
      });
      assert(rawText(withSecret).includes("疑似密钥"), "a credential URL is refused in a mixed batch");
      assert(!rawText(withSecret).includes("sk-live-abcdefghijklmnop"),
        "a refused credential URL is redacted in the tool result");
    }

    // ---- 4. page budget: 10 pages per question ------------------------------
    {
      const urls = Array.from({ length: 11 }, (_, i) => "allowed.example/p" + i);
      await tickets("user", urls);
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "page body"));
      const tool = makeTool(provider, ["allowed.example"]);
      assert(/pagesRead/.test(tool.description) && /pagesRemaining/.test(tool.description)
        && /page_budget/.test(tool.description) && /call_budget/.test(tool.description),
        "the description names the budget fields and both skipped reasons");
      assert(/snippet/.test(tool.description),
        "the description says the fields live in the payload inside snippet, where the model actually reads them");
      assert(/new pages/.test(tool.description),
        "the description counts new pages only, since a page already read costs no budget");

      await tool.execute("t11", { handles: urls.slice(0, 5).map((url) => "https://" + url) });
      const second = await tool.execute("t12", { handles: urls.slice(5, 10).map((url) => "https://" + url) });
      assert(envelope(second).pagesRead === 10, "ten pages fill the budget");
      const third = await tool.execute("t13", { handles: ["https://" + urls[10]!] });
      const thirdBody = envelope(third);
      assert(thirdBody.pages.length === 0, "the eleventh page is not fetched");
      const statedPages = /at most (\d+) new pages/.exec(tool.description)?.[1];
      assert(statedPages !== undefined && Number(statedPages) === FETCH_LIMITS.maxPages,
        "the description states the same page budget the read loop slices with");
      assert(Number(statedPages) === thirdBody.pagesRead,
        "that stated budget is the count at which the next page got skipped");
      assert(thirdBody.skipped.length === 1 && thirdBody.skipped[0].reason === "page_budget",
        "the over-budget URL is reported as skipped");
      assert(provider.calls.length === 2, "only the in-budget batches call upstream");
      const stillQuota = await tool.execute("t13b", { handles: ["https://" + urls[10]!] });
      assert(rawText(stillQuota).includes("读页到上限"),
        "a page-budget block does not advance the empty streak");
      assert(rawText(stillQuota).includes("新页"),
        "the budget message counts new pages too, so it cannot contradict the description");
      const quotaAgain = await tool.execute("t13c", { handles: ["https://" + urls[10]!] });
      assert(rawText(quotaAgain).includes("读页到上限"),
        "a second page-budget block is still quota, not a soft stop");
    }

    // ---- 5. two empty batches soft-stop fetch ------------------------------
    {
      const urls = ["allowed.example/e1", "allowed.example/e2", "allowed.example/e3"];
      await tickets("user", urls);
      const provider = new FakeProvider((batch) => ({
        provider: "exa",
        pages: [],
        failures: batch.map((url) => ({ url, errorClass: "permanent-protocol", message: "no body" })),
      }));
      const tool = makeTool(provider, ["allowed.example"]);
      const first = await tool.execute("t14", { handles: ["https://allowed.example/e1"] });
      const firstBody = envelope(first);
      assert(firstBody.failures.length === 1 && first.isError === true, "a failed page is a tool error");
      await tool.execute("t15", { handles: ["https://allowed.example/e2"] });
      const stopped = await tool.execute("t16", { handles: ["https://allowed.example/e3"] });
      assert(rawText(stopped).includes("连续 2 次没拿到新内容"), "the third call is soft-stopped");
      assert(!rawText(stopped).includes("pagesRead"),
        "a stopped call answers with a sentence, not the budget fields");
      assert(provider.calls.length === 2, "a soft-stopped call does not reach upstream");
    }

    // ---- 6. two fully rejected batches soft-stop fetch ---------------------
    {
      await tickets("user", ["blocked.example/1", "blocked.example/2", "blocked.example/3"]);
      const provider = new FakeProvider(() => pageEnvelope(["https://blocked.example/1"]));
      const tool = makeTool(provider, [], ["blocked.example"]);
      await tool.execute("t17", { handles: ["https://blocked.example/1"] });
      const second = await tool.execute("t18", { handles: ["https://blocked.example/2"] });
      assert(rawText(second).includes("禁止列表"), "the stopped batch still names why each URL was refused");
      assert(rawText(second).includes("连续 2 次整批网址都没被放行"), "the second fully rejected batch stops reads");
      assert(!rawText(second).includes("pagesRead"),
        "an all-rejected call answers with refusals, not the budget fields");
      const third = await tool.execute("t19", { handles: ["https://blocked.example/3"] });
      assert(rawText(third).includes("连续 2 次整批网址都没被放行"), "later calls stay stopped");
      assert(provider.calls.length === 0, "no rejected batch reaches upstream");
    }

    // ---- 6b. no fetch source is a wiring state, not an empty read ----------
    {
      await tickets("user", ["allowed.example/n1", "allowed.example/n2", "allowed.example/n3"]);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const first = await tool.execute("t19b", { handles: ["https://allowed.example/n1"] });
      await tool.execute("t19c", { handles: ["https://allowed.example/n2"] });
      const third = await tool.execute("t19d", { handles: ["https://allowed.example/n3"] });
      assert(rawText(first).includes("没有可用的抓取信息源"), "an empty source list says so");
      assert(rawText(third).includes("没有可用的抓取信息源"),
        "a missing fetch source does not advance the empty streak");
    }

    // ---- 7. budget: reserve before the request, settle after ----------------
    {
      await tickets("user", ["allowed.example/b1", "allowed.example/b2"]);
      const settlements: Array<[number, number]> = [];
      const ledger: BudgetLedgerPort & { reserve: boolean } = {
        reserve: false,
        reserveCalls: () => ledger.reserve,
        settleCalls: (_id: string, reserved: number, actual: number) => { settlements.push([reserved, actual]); },
        reserveTokens: () => true, settleTokens: () => {},
        reserveUsd: () => true, settleUsd: () => {},
      };
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "budget body"));
      const tool = makeTool(provider, ["allowed.example"], [], ledger);

      const rejected = await tool.execute("t20", { handles: ["https://allowed.example/b1"] });
      assert(rawText(rejected).includes("抓页额度用完了"), "a rejected call reserve is an in-band Chinese message");
      assert(provider.calls.length === 0, "a rejected budget never sends a request");

      ledger.reserve = true;
      await tool.execute("t21", { handles: ["https://allowed.example/b2"] });
      assert(provider.calls.length === 1, "a granted reserve sends the request");
      assert(settlements.length === 1 && settlements[0]![0] === 1 && settlements[0]![1] === 1,
        "one upstream request reserves and settles one call");
    }

    // ---- 7b. a later chunk's budget stop keeps the pages already read -------
    {
      await tickets("user", ["allowed.example/c1", "allowed.example/c2"]);
      let reserveCount = 0;
      const ledger: BudgetLedgerPort = {
        reserveCalls: () => reserveCount++ === 0,
        settleCalls: () => {},
        reserveTokens: () => true, settleTokens: () => {},
        reserveUsd: () => true, settleUsd: () => {},
      };
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "first chunk body"), "exa", 1);
      const tool = makeTool(provider, ["allowed.example"], [], ledger);
      const result = await tool.execute("t24", {
        handles: ["https://allowed.example/c1", "https://allowed.example/c2"],
      });
      const body = envelope(result);
      assert(provider.calls.length === 1, "the first chunk is read before the budget runs out");
      assert(body.pages.length === 1, "a budget stop later in the call keeps the page already read");
      assert(body.skipped.length === 1 && body.skipped[0]!.reason === "call_budget",
        "the unread URL is reported as skipped for the call budget");
      assert(body.notice?.includes("抓页额度用完了") === true, "the result still says the call budget ran out");
      assert(!result.isError, "a partial budget stop is not a whole-call error");
    }

    // ---- 7c. a broken ledger fails open, not as an exhausted budget ---------
    {
      await tickets("user", ["allowed.example/l1"]);
      const ledger: BudgetLedgerPort = {
        reserveCalls: () => { throw new Error("ledger unavailable"); },
        settleCalls: () => {},
        reserveTokens: () => true, settleTokens: () => {},
        reserveUsd: () => true, settleUsd: () => {},
      };
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "ledger body"));
      const tool = makeTool(provider, ["allowed.example"], [], ledger);
      const result = await tool.execute("t24b", { handles: ["https://allowed.example/l1"] });
      assert(envelope(result).pages.length === 1, "a ledger fault still runs the read");
      assert(!rawText(result).includes("抓页额度用完了"), "a ledger fault is not reported as an exhausted budget");
    }

    // ---- 7d. a thrown provider moves the whole batch to the next arm --------
    {
      await tickets("user", ["allowed.example/f1", "allowed.example/f2"]);
      const broken = new FakeProvider(() => { throw new Error("arm down"); }, "broken", 1);
      const good = new FakeProvider((batch) => pageEnvelope(batch, "second arm"), "good", 1);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [broken, good],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t24c", {
        handles: ["https://allowed.example/f1", "https://allowed.example/f2"],
      });
      assert(broken.calls.length === 1, "a thrown arm is not retried for its next chunk");
      assert(good.calls.length === 2 && envelope(result).pages.length === 2,
        "the next arm reads both URLs");
    }

    // ---- 7d2. a zero maxUrlsPerCall does not loop forever -------------------
    {
      await tickets("user", ["allowed.example/z1", "allowed.example/z2"]);
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "zero cap"), "exa", 0);
      const tool = makeTool(provider, ["allowed.example"]);
      const result = await tool.execute("t24c2", {
        handles: ["https://allowed.example/z1", "https://allowed.example/z2"],
      });
      assert(provider.calls.length === 2 && envelope(result).pages.length === 2,
        "a zero provider cap is treated as one URL per call");
    }

    // ---- 7e. a cache-only batch does not trip the empty streak --------------
    {
      await tickets("user", ["allowed.example/cached"]);
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "cached body"));
      const tool = makeTool(provider, ["allowed.example"]);
      await tool.execute("t24d", { handles: ["https://allowed.example/cached"] });
      const again = await tool.execute("t24e", { handles: ["https://allowed.example/cached"] });
      const third = await tool.execute("t24f", { handles: ["https://allowed.example/cached"] });
      assert(envelope(again).pages.length === 1 && envelope(third).pages.length === 1,
        "a cached page is returned on every call");
      assert(!rawText(third).includes("连续 2 次没拿到新内容"),
        "cache-only reads do not advance the empty streak");
    }

    // ---- 7f. cache + a rejected URL still advances the empty streak --------
    {
      await tickets("user", ["allowed.example/cache-plus"]);
      const provider = new FakeProvider((batch) => pageEnvelope(batch, "cached"));
      const tool = makeTool(provider, ["allowed.example"]);
      await tool.execute("t24g", { handles: ["https://allowed.example/cache-plus"] });
      await tool.execute("t24h", {
        handles: ["https://allowed.example/cache-plus", "https://allowed.example/invented"],
      });
      await tool.execute("t24i", {
        handles: ["https://allowed.example/cache-plus", "https://allowed.example/invented"],
      });
      const stopped = await tool.execute("t24j", { handles: ["https://allowed.example/cache-plus"] });
      assert(rawText(stopped).includes("连续 2 次没拿到新内容"),
        "cache plus a rejected URL still trips the empty-batch stop");
    }

    // ---- 7g. upstream down does not count as an empty batch ---------------
    {
      await tickets("user", ["allowed.example/down"]);
      const provider = new FakeProvider(() => { throw new Error("provider down"); }, "down", 5);
      const tool = makeTool(provider, ["allowed.example"]);
      const first = await tool.execute("t24k", { handles: ["https://allowed.example/down"] });
      assert(rawText(first).includes("都退场了") && !rawText(first).includes("稍后再试"),
        "when the last arm dies on this call, the notice stops telling the model to retry");
      await tool.execute("t24l", { handles: ["allowed.example/down"] });
      const third = await tool.execute("t24m", { handles: ["allowed.example/down"] });
      const text = rawText(third);
      assert(text.includes("都退场了"),
        "once every arm is dead the notice still says every arm retired");
      assert(!text.includes("稍后再试"), "and it does not ask for a retry that would send nothing");
      assert(!text.includes("连续 2 次没拿到新内容"),
        "an upstream outage does not trip the empty-batch stop");
    }

    // ---- 7h. a dead arm stays dead for the rest of the run (#610) --------
    {
      await tickets("user", ["allowed.example/dead1", "allowed.example/dead2"]);
      const dead = new FakeProvider(() => { throw new Error("quota exhausted"); }, "exa", 5);
      const backup = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "backup body" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [dead, backup],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      await tool.execute("t25a", { handles: ["https://allowed.example/dead1"] });
      const second = await tool.execute("t25b", { handles: ["https://allowed.example/dead2"] });
      assert(dead.calls.length === 1, "a dead arm is not called again in the same run");
      assert(backup.calls.length === 2 && envelope(second).pages.length === 1,
        "the next arm carries the second read");
    }

    // ---- 7i. only the failed page moves to the next arm (#610) ------------
    {
      await tickets("user", ["allowed.example/p1", "allowed.example/p2"]);
      const first = new FakeProvider(() => ({
        provider: "exa",
        pages: [{ url: "https://allowed.example/p1", text: "first body" }],
        failures: [{ url: "https://allowed.example/p2", errorClass: "unknown", message: "empty body", retryable: true }],
      }), "exa", 5);
      const second = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "second body" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [first, second],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t25c", {
        handles: ["https://allowed.example/p1", "https://allowed.example/p2"],
      });
      assert(first.calls.length === 1, "the first arm asks for the whole batch once");
      assert(second.calls.length === 1 && second.calls[0]!.length === 1,
        "only the failed page is re-requested from the next arm");
      assert(second.calls[0]![0] === "https://allowed.example/p2", "the next arm gets the failed URL");
      const body = envelope(result);
      assert(body.pages.length === 2 && body.failures.length === 0, "both pages are read");
      assert(body.pages.find((page) => page.url === "https://allowed.example/p1")?.provider === "exa",
        "the page names the arm that read it");
      assert(body.pages.find((page) => page.url === "https://allowed.example/p2")?.provider === "tavily",
        "the retried page names its own arm");
      const exaCount = body.providers.find((entry) => entry.id === "exa");
      const tavilyCount = body.providers.find((entry) => entry.id === "tavily");
      assert(exaCount?.calls === 1 && exaCount?.pages === 1, "the envelope counts exa");
      assert(tavilyCount?.calls === 1 && tavilyCount?.pages === 1, "the envelope counts tavily");
    }

    // ---- 7j. a final page failure never switches arms (#610) --------------
    {
      await tickets("user", ["allowed.example/gone"]);
      const first = new FakeProvider(() => ({
        provider: "exa",
        pages: [],
        failures: [{ url: "https://allowed.example/gone", errorClass: "permanent-protocol", message: "HTTP 404", retryable: false }],
      }), "exa", 5);
      const second = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "should not run" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [first, second],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t25d", { handles: ["https://allowed.example/gone"] });
      assert(second.calls.length === 0, "a 404 does not reach the next arm");
      assert(envelope(result).failures.length === 1 && envelope(result).pages.length === 0,
        "the 404 is reported without a page");
    }

    // ---- 7k. a per-URL arm-level fault retires the arm too (#610) --------
    {
      await tickets("user", ["allowed.example/q1", "allowed.example/q2", "allowed.example/q3"]);
      const first = new FakeProvider(() => ({
        provider: "exa",
        pages: [{ url: "https://allowed.example/q1", text: "first body" }],
        failures: [
          { url: "https://allowed.example/q2", errorClass: "free-quota-exhausted", message: "free quota exhausted", retryable: true },
          { url: "https://allowed.example/q3", errorClass: "free-quota-exhausted", message: "free quota exhausted", retryable: true },
        ],
      }), "exa", 5);
      const second = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "second body" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [first, second],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t25e", {
        handles: [
          "https://allowed.example/q1",
          "https://allowed.example/q2",
          "https://allowed.example/q3",
        ],
      });
      const body = envelope(result);
      assert(first.calls.length === 1, "an arm retired by a per-URL fault is not called again");
      assert(second.calls.length === 1 && second.calls[0]!.length === 2,
        "the unread URLs go to the next arm in one call");
      assert(body.pages.length === 3, "the page the first arm read is kept");
      assert(body.pages.find((page) => page.url === "https://allowed.example/q1")?.provider === "exa",
        "the kept page still names the arm that read it");
      const exaCount = body.providers.find((entry) => entry.id === "exa");
      assert(exaCount?.calls === 1 && exaCount?.pages === 1, "the envelope counts the retired arm once");
    }

    // ---- 7l. a mixed batch keeps the final page final (#610) --------------
    {
      await tickets("user", ["allowed.example/deny", "allowed.example/gone"]);
      const first = new FakeProvider(() => ({
        provider: "exa",
        pages: [],
        failures: [
          { url: "https://allowed.example/deny", errorClass: "permanent-auth", message: "CRAWL_FORBIDDEN", retryable: true },
          { url: "https://allowed.example/gone", errorClass: "permanent-protocol", message: "HTTP 404", retryable: false },
        ],
      }), "exa", 5);
      const second = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "second body" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [first, second],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t25f", {
        handles: ["https://allowed.example/deny", "https://allowed.example/gone"],
      });
      const body = envelope(result);
      assert(second.calls.length === 1 && second.calls[0]!.length === 1,
        "only the arm-level page goes to the next arm");
      assert(second.calls[0]![0] === "https://allowed.example/deny", "the next arm gets the arm-level page");
      const gone = body.failures.find((failure) => failure.url === "https://allowed.example/gone");
      assert(gone?.errorClass === "permanent-protocol",
        "a 404 listed after the arm fault is still this page's final failure");
      assert(body.pages.length === 1, "the page the next arm read is in the envelope");
    }

    // ---- 7m. a marked arm fault retires the arm, not the batch (#610) ----
    {
      await tickets("user", ["allowed.example/t1", "allowed.example/t2", "allowed.example/t3"]);
      const first = new FakeProvider(() => ({
        provider: "anysearch",
        pages: [{ url: "https://allowed.example/t1", text: "first body" }],
        // transient class, but the adapter knows the request itself threw.
        failures: [{ url: "https://allowed.example/t2", errorClass: "transient", message: "timed out", retryable: true, armFault: true }],
      }), "anysearch", 1);
      const second = new FakeProvider((urls) => ({
        provider: "exa",
        pages: urls.map((url) => ({ url, text: "second body" })),
        failures: [],
      }), "exa", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [first, second],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const result = await tool.execute("t25g", {
        handles: [
          "https://allowed.example/t1",
          "https://allowed.example/t2",
          "https://allowed.example/t3",
        ],
      });
      const body = envelope(result);
      assert(first.calls.length === 1, "an arm marked as faulted is not called for the next URL");
      assert(second.calls.length === 1 && second.calls[0]!.length === 2,
        "both unread URLs go to the next arm in one call");
      assert(body.pages.length === 3 && body.failures.length === 0, "all three pages end up read");
      assert(body.pages.find((page) => page.url === "https://allowed.example/t1")?.provider === "anysearch",
        "the page read before the fault keeps naming its arm");
    }

    // ---- 7n. tool's own deadline does not retire the arm (#610) ----------
    {
      await tickets("user", ["allowed.example/slow-wall", "allowed.example/fast-next"]);
      let attempt = 0;
      const slowThenFast = new FakeProvider(async (urls, signal) => {
        attempt++;
        if (attempt === 1) {
          await new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return {
          provider: "exa",
          pages: urls.map((url) => ({ url, text: "exa recovered" })),
          failures: [],
        };
      }, "exa", 5);
      const backup = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "tavily backup" })),
        failures: [],
      }), "tavily", 5);
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [slowThenFast, backup],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
        callTimeoutMs: 25,
      });
      const first = await tool.execute("t25h1", { handles: ["https://allowed.example/slow-wall"] });
      assert(envelope(first).pages[0]?.provider === "tavily",
        "a timed-out URL falls back to the next arm");
      const second = await tool.execute("t25h2", { handles: ["https://allowed.example/fast-next"] });
      assert(slowThenFast.calls.length === 2 && envelope(second).pages[0]?.provider === "exa",
        "the timed-out arm is not retired and handles the next call in the same run");

      // Single-arm timeout keeps the arm alive, so the notice still invites a retry.
      await tickets("user", ["allowed.example/slow-only"]);
      const slowOnly = new FakeProvider(async (_urls, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return pageEnvelope([]);
      }, "exa", 5);
      const singleTool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [slowOnly],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
        callTimeoutMs: 25,
      });
      const timedOutOnly = await singleTool.execute("t25h3", { handles: ["https://allowed.example/slow-only"] });
      assert(rawText(timedOutOnly).includes("没有回包") && !rawText(timedOutOnly).includes("都退场了"),
        "a single-arm timeout keeps PROVIDER_NO_REPLY_MESSAGE because the arm is still alive");

      // Multi-chunk batch (maxUrlsPerCall = 1): two consecutive timeouts retire
      // the stalled arm so remaining chunks do not each wait out a full deadline.
      await tickets("user", ["allowed.example/mc1", "allowed.example/mc2", "allowed.example/mc3"]);
      const stalled = new FakeProvider(async (_urls, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return pageEnvelope([]);
      }, "anysearch", 1);
      const fastFallback = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: urls.map((url) => ({ url, text: "fallback body" })),
        failures: [],
      }), "tavily", 5);
      const multiChunkTool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [stalled, fastFallback],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
        callTimeoutMs: 25,
      });
      const mcResult = await multiChunkTool.execute("t25h4", {
        handles: [
          "https://allowed.example/mc1",
          "https://allowed.example/mc2",
          "https://allowed.example/mc3",
        ],
      });
      assert(stalled.calls.length === 2,
        "a stalled 1-URL arm retires after 2 consecutive timeouts instead of waiting for every chunk (got " + stalled.calls.length + ")");
      assert(fastFallback.calls.length === 1 && envelope(mcResult).pages.length === 3,
        "all three URLs move to the fallback arm and succeed");

      // A target site's own "504 Gateway Timeout" (without timedOut: true) must
      // NOT retire the provider even twice in a row; an adapter-marked timedOut
      // failure DOES count toward the 2-timeout retirement cap.
      await tickets("user", [
        "allowed.example/g504a", "allowed.example/g504b", "allowed.example/g504c",
        "allowed.example/td1", "allowed.example/td2", "allowed.example/td3",
      ]);
      const site504 = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: [],
        failures: urls.map((url) => ({ url, errorClass: "transient", message: "504 Gateway Timeout", retryable: true })),
      }), "tavily", 1);
      const site504Backup = new FakeProvider((urls) => ({
        provider: "anysearch",
        pages: urls.map((url) => ({ url, text: "backup" })),
        failures: [],
      }), "anysearch", 5);
      const site504Tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [site504, site504Backup],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      await site504Tool.execute("t25h5", {
        handles: [
          "https://allowed.example/g504a",
          "https://allowed.example/g504b",
          "https://allowed.example/g504c",
        ],
      });
      assert(site504.calls.length === 3,
        "unmarked 504 Gateway Timeout failures do not retire the arm (got " + site504.calls.length + ")");

      const markedTimeout = new FakeProvider((urls) => ({
        provider: "tavily",
        pages: [],
        failures: urls.map((url) => ({
          url,
          errorClass: "transient",
          message: "This operation was aborted",
          retryable: true,
          timedOut: true,
        })),
      }), "tavily", 1);
      const markedBackup = new FakeProvider((urls) => ({
        provider: "anysearch",
        pages: urls.map((url) => ({ url, text: "backup" })),
        failures: [],
      }), "anysearch", 5);
      const markedTool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers: [markedTimeout, markedBackup],
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const markedRes = await markedTool.execute("t25h6", {
        handles: [
          "https://allowed.example/td1",
          "https://allowed.example/td2",
          "https://allowed.example/td3",
        ],
      });
      assert(markedTimeout.calls.length === 2,
        "adapter-marked timedOut failures retire the arm after 2 chunks even without 'timeout' in message (got " + markedTimeout.calls.length + ")");
      assert(envelope(markedRes).pages.length === 3, "all three URLs still succeed via fallback");
    }

    // ---- 8. parameter errors are ordinary tool errors ----------------------
    {
      const provider = new FakeProvider(() => pageEnvelope([]));
      const tool = makeTool(provider);
      const empty = await tool.execute("t22", { handles: [] });
      assert(rawText(empty).includes("1–5 个"), "an empty handle list is rejected");
      const tooMany = await tool.execute("t23", {
        handles: Array.from({ length: 6 }, (_, i) => "allowed.example/x" + i),
      });
      assert(rawText(tooMany).includes("1–5 个"), "more than five handles is rejected");
      assert(provider.calls.length === 0, "invalid parameters never reach upstream");
      assert(!rawText(empty).includes("pagesRead") && !rawText(tooMany).includes("pagesRead"),
        "a parameter error does not carry the budget fields, as the description says");
    }

    // ---- 9. site-limited guidance + session TOFU ---------------------------
    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "DOC BODY"));
      const plain = makeTool(provider);
      const missing = await plain.execute("t25a", { handles: ["https://docs.headless.example/guide"] });
      assert(rawText(missing).includes("site:docs.headless.example"),
        "a no-ticket refusal teaches a site: query with the host");
      assert(rawText(missing).includes("非交互模式"),
        "a no-ticket refusal without a prompt says it cannot ask");
      assert(provider.calls.length === 0, "a no-ticket refusal never reaches a provider");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "DOC BODY"));
      const asked: Array<{ domain: string; urls: readonly string[] }> = [];
      const tool = makeTool(provider, [], [], undefined, async (request) => {
        asked.push(request);
        return true;
      });
      const url = "https://docs.tofu.example/guide";
      const grant = await tool.execute("t25b", { handles: [url], requestTrustFor: "docs.tofu.example" });
      assert(rawText(grant).includes("已信任"), "the interactive prompt grants the exact host");
      assert(asked.length === 1 && asked[0]!.domain === "docs.tofu.example",
        "the user sees the normalized host");
      assert(asked[0]!.urls[0] === url, "the user sees the full URL before consenting");
      assert(provider.calls.length === 0, "the trust grant reads no page");
      assert(store.hasFetchTicket(session.id, "tofu", "docs.tofu.example"),
        "the grant writes one session tofu ticket");

      const read = envelope(await tool.execute("t25c", { handles: [url] }));
      assert(provider.calls.length === 1 && read.pages.length === 1,
        "the retry reads the same URL through the session ticket");
      assert(asked.length === 1, "the retry does not ask again");

      const sibling = await tool.execute("t25d", {
        handles: ["https://api.tofu.example/other"],
      });
      assert(rawText(sibling).includes("不在本会话的搜索结果或用户消息里") && asked.length === 1,
        "a sibling subdomain is a different host and is not covered by the ticket");
      const siblingGrant = await tool.execute("t25d2", {
        handles: ["https://api.tofu.example/other"], requestTrustFor: "api.tofu.example",
      });
      assert(rawText(siblingGrant).includes("已信任") && asked.length === 2,
        "the sibling host needs its own prompt");
      const siblingRead = envelope(await tool.execute("t25d3", {
        handles: ["https://api.tofu.example/other"],
      }));
      assert(siblingRead.pages.length === 1, "the sibling ticket reads the sibling host");

      const repeat = envelope(await tool.execute("t25e", {
        handles: [url], requestTrustFor: "docs.tofu.example",
      }));
      assert(repeat.pages.length === 1 && asked.length === 2,
        "a trust parameter on an already-trusted host falls through to reading");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "DOC BODY"));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => {
        asked++;
        return asked === 1 ? undefined : true;
      });
      const refused = await tool.execute("t25f", {
        handles: ["https://docs.cannot.example/guide"],
        requestTrustFor: "docs.cannot.example",
      });
      assert(rawText(refused).includes("没能向用户确认"),
        "an unanswered prompt reads as unavailable, not as a user refusal");
      assert(!store.hasFetchTicket(session.id, "tofu", "docs.cannot.example"),
        "an unanswered prompt writes no ticket");
      const granted = await tool.execute("t25f2", {
        handles: ["https://docs.cannot.example/guide"],
        requestTrustFor: "docs.cannot.example",
      });
      assert(rawText(granted).includes("已信任") && asked === 2,
        "a prompt nobody answered does not use up the prompt budget");
      assert(store.hasFetchTicket(session.id, "tofu", "docs.cannot.example"),
        "the next answered prompt still writes the ticket");
    }

    for (const mode of ["undefined", "throw"] as const) {
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => {
        asked++;
        if (asked <= 2) {
          if (mode === "throw") throw new Error("adapter broke");
          return undefined;
        }
        return true;
      });
      const first = await tool.execute("t25u-" + mode + "-1", {
        handles: ["https://docs.dirty.example/a"], requestTrustFor: "docs.dirty.example",
      });
      assert(rawText(first).includes("没能向用户确认") && !rawText(first).includes("不再受理 requestTrustFor"),
        mode + ": the first broken answer is unavailable, not yet closed");
      const second = await tool.execute("t25u-" + mode + "-2", {
        handles: ["https://docs.dirty.example/b"], requestTrustFor: "docs.dirty.example",
      });
      assert(rawText(second).includes("不再受理 requestTrustFor"),
        mode + ": the second broken answer closes the trust path");
      const third = await tool.execute("t25u-" + mode + "-3", {
        handles: ["https://docs.dirty.example/c"], requestTrustFor: "docs.dirty.example",
      });
      assert(asked === 2 && rawText(third).includes("别再带 requestTrustFor"),
        mode + ": a closed path never reaches the adapter again");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "WWW BODY"));
      let asked = 0;
      let shown: readonly string[] = [];
      const tool = makeTool(provider, [], [], undefined, async (request) => {
        asked++;
        shown = request.urls;
        return true;
      });
      const bare = "www.wwwtofu.example/guide";
      const grant = await tool.execute("t25n", { handles: [bare], requestTrustFor: "wwwtofu.example" });
      assert(rawText(grant).includes("已信任") && asked === 1 && shown[0] === "https://wwwtofu.example/guide",
        "a bare www handle is trusted under the host the read will use");
      const read = envelope(await tool.execute("t25o", { handles: [bare] }));
      assert(read.pages.length === 1 && provider.calls.length === 1,
        "the retry reads the same effective host");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls, "HTTP BODY"));
      let asked = 0;
      let shown: readonly string[] = [];
      const tool = makeTool(provider, [], [], undefined, async (request) => {
        asked++;
        shown = request.urls;
        return true;
      });
      const handle = "http://www.http-tofu.example/guide";
      const wrong = await tool.execute("t25p0", {
        handles: [handle], requestTrustFor: "www.http-tofu.example",
      });
      assert(rawText(wrong).includes("只能有同一个主机下的网址") && asked === 0,
        "an http handle without an http ticket is trusted under the effective https host");
      const grant = await tool.execute("t25p1", { handles: [handle], requestTrustFor: "http-tofu.example" });
      assert(rawText(grant).includes("已信任") && asked === 1 && shown[0] === "https://http-tofu.example/guide",
        "the prompt shows the https URL the read will use");
      const read = envelope(await tool.execute("t25p2", { handles: [handle] }));
      assert(read.pages.length === 1 && provider.calls.length === 1,
        "the retry reads the effective https URL through the ticket");
    }

    {
      // Each malformed request is its own run: one costs a trust spin, so two in
      // the same run would close the path before the next case could be checked.
      const badTrust = async (id: string, params: Record<string, unknown>, expected: string) => {
        const provider = new FakeProvider((urls) => pageEnvelope(urls));
        let asked = 0;
        const tool = makeTool(provider, [], [], undefined, async () => { asked++; return true; });
        const result = await tool.execute(id, params);
        assert(rawText(result).includes(expected), expected);
        assert(asked === 0 && provider.calls.length === 0, "a parameter mistake neither prompts nor reads");
      };
      await badTrust("t25f", {
        handles: ["https://other.example/page"], requestTrustFor: "tofu2.example",
      }, "只能有同一个主机下的网址");
      await badTrust("t25f2", {
        handles: ["https://docs.tofu2.example/page"], requestTrustFor: "tofu2.example",
      }, "只能有同一个主机下的网址");
      await badTrust("t25f3", {
        handles: ["https://docs.example.co.uk/page"], requestTrustFor: "co.uk",
      }, "只能有同一个主机下的网址");
      await badTrust("t25g", {
        handles: ["https://docs.tofu2.example/page"], requestTrustFor: "https://tofu2.example",
      }, "只收一个主机名");
      await badTrust("t25h", {
        handles: ["m:1"], requestTrustFor: "tofu2.example",
      }, "不能有 m: 句柄");

      // Two malformed requests in one run close the trust path: retrying a wrong
      // host name forever must reach a stop somewhere.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return true; });
      await tool.execute("t25h2", { handles: ["m:1"], requestTrustFor: "tofu2.example" });
      const secondBad = await tool.execute("t25h3", { handles: ["https://other.example/p"], requestTrustFor: "tofu2.example" });
      assert(rawText(secondBad).includes("不再受理 requestTrustFor"),
        "a second malformed trust request closes the trust path");
      const ignored = await tool.execute("t25h4", { handles: ["https://docs.tofu2.example/page"], requestTrustFor: "tofu2.example" });
      assert(asked === 0 && rawText(ignored).includes("别再带 requestTrustFor"),
        "once closed, a well-formed request is ignored and the handle is judged normally");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const confirm = async () => { asked++; return true; };
      const denyTool = makeTool(provider, [], ["docs.deny.example"], undefined, confirm);
      const denied = await denyTool.execute("t25i", {
        handles: ["https://docs.deny.example/page"], requestTrustFor: "docs.deny.example",
      });
      assert(rawText(denied).includes("禁止列表"), "a deny-listed domain cannot be trusted");
      const allowTool = makeTool(provider, ["allowed.example"], [], undefined, confirm);
      const notAllowed = await allowTool.execute("t25j", {
        handles: ["https://docs.gated.example/page"], requestTrustFor: "docs.gated.example",
      });
      assert(rawText(notAllowed).includes("不在当前领域白名单"), "an allowlist is a hard cap for TOFU too");
      const privateTool = makeTool(provider, [], [], undefined, confirm);
      const privateUrl = await privateTool.execute("t25k", {
        handles: ["http://127.0.0.1/private"], requestTrustFor: "127.0.0.1",
      });
      assert(rawText(privateUrl).includes("只收一个主机名") || rawText(privateUrl).includes("这个地址不能抓"),
        "a private host never becomes a trust question");
      assert(asked === 0 && provider.calls.length === 0, "policy refusals never prompt or read");
      assert(!store.hasFetchTicket(session.id, "tofu", "docs.deny.example"),
        "a refused domain writes no ticket");
    }

    {
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return false; });
      const first = await tool.execute("t25l", {
        handles: ["https://docs.no.example/page"], requestTrustFor: "docs.no.example",
      });
      assert(rawText(first).includes("没有同意"), "a declined prompt refuses in-band");
      const second = await tool.execute("t25m", {
        handles: ["https://docs.no.example/other"], requestTrustFor: "docs.no.example",
      });
      assert(rawText(second).includes("没有同意") && asked === 1,
        "a declined host is not asked twice in the same run");
      assert(!rawText(second).includes("这轮抓页已经停了"),
        "one repeat of a declined host is not yet the rejected-batch stop");
      assert(!store.hasFetchTicket(session.id, "tofu", "docs.no.example"), "a decline writes no ticket");

      // A decline must not block the rest of the run: a URL the user pasted is
      // still readable, and a different host can still be asked about.
      const pasted = envelope(await tool.execute("t25m2", { handles: ["example.com/user-pasted"] }));
      assert(pasted.pages.length === 1 && !rawText(first).includes("这轮抓页已经停了"),
        "a trust refusal does not stop the run");
      const noTicket = await tool.execute("t25m3", { handles: ["https://docs.other.example/page"] });
      assert(rawText(noTicket).includes("还搜不到的话") && !rawText(noTicket).includes("别再带 requestTrustFor"),
        "a host nobody answered still invites a trust request");
    }

    {
      // The run must count a real policy refusal, but not the human's answer.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return false; });
      await tool.execute("t25r1", { handles: ["https://docs.deny2.example/a"], requestTrustFor: "docs.deny2.example" });
      const again = await tool.execute("t25r2", { handles: ["https://docs.deny2.example/b"] });
      assert(rawText(again).includes("信任这条路已经用完了") && !rawText(again).includes("还搜不到的话"),
        "an answered host is not invited to ask again");
      assert(asked === 1, "an answered host prompts exactly once");
    }

    {
      // A store that cannot write a ticket must not turn one consent into a
      // re-prompt loop.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const failingStore: FetchStorePort = {
        saveFetchTickets: async () => { throw new Error("disk full"); },
        savePage: (sessionId, input) => store.savePage(sessionId, input),
        hasFetchTicket: (sessionId, kind, value) => store.hasFetchTicket(sessionId, kind, value),
        searchRowForFetch: (sessionId, rowId) => store.searchRowForFetch(sessionId, rowId),
      };
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return true; }, failingStore);
      const handle = "https://docs.broke.example/page";
      const first = await tool.execute("t25q1", { handles: [handle], requestTrustFor: "docs.broke.example" });
      assert(rawText(first).includes("别再问了") && asked === 1,
        "a failed ticket write says the ticket is missing and not to ask again");
      const second = await tool.execute("t25q2", { handles: [handle], requestTrustFor: "docs.broke.example" });
      assert(rawText(second).includes("别再问了") && asked === 1,
        "a retry after a failed write does not prompt the user again");
      assert(provider.calls.length === 0, "neither call reads a page");
    }

    {
      // Ctrl-C must end the prompt wait instead of leaving it stuck.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      const controller = new AbortController();
      let received: AbortSignal | undefined;
      const tool = makeTool(provider, [], [], undefined, (_request, signal) => {
        received = signal;
        return new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
      });
      const pending = tool.execute("t25s1", { handles: ["https://docs.abort.example/a"], requestTrustFor: "docs.abort.example" }, controller.signal);
      assert(received !== undefined && received === controller.signal, "the prompt receives the caller's abort signal");
      controller.abort();
      const result = await pending;
      assert(rawText(result).includes("取消") && !rawText(result).includes("没有同意"), "an aborted prompt names cancellation, not a decline");
      assert(provider.calls.length === 0, "an aborted prompt reads no page");
    }

    {
      // One run may only show so many trust questions: a model steered by page
      // text must not turn the user into a y/N machine.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return false; });
      for (const host of ["one", "two", "three"]) {
        await tool.execute("t25t-" + host, {
          handles: ["https://docs." + host + ".example/a"], requestTrustFor: "docs." + host + ".example",
        });
      }
      assert(asked === 3, "the run shows the allowed number of trust questions");
      const overLimit = await tool.execute("t25t-over", {
        handles: ["https://docs.four.example/a"], requestTrustFor: "docs.four.example",
      });
      assert(rawText(overLimit).includes("不再弹确认") && asked === 3,
        "a trust question past the allowance is refused without prompting");
      assert(!store.hasFetchTicket(session.id, "tofu", "docs.four.example"), "the refusal writes no ticket");

      // Not closing the trust path on one refusal keeps a real page readable.
      await store.saveFetchTickets(session.id, "user", ["https://readable.example/page"]);
      const readable = await tool.execute("t25t-read", { handles: ["https://readable.example/page"] });
      assert(envelope(readable).pages.length === 1,
        "a ticketed URL is still readable after the trust allowance ran out");
      const plain = await tool.execute("t25t-plain", { handles: ["https://docs.five.example/a"] });
      assert(rawText(plain).includes("别再带 requestTrustFor"),
        "a no-ticket refusal after the allowance stops suggesting a trust request");

      // Asking for trust over and over asks nobody anything, so it closes the
      // trust path alone — page reading keeps its own budget.
      const spin = await tool.execute("t25t-spin", {
        handles: ["https://docs.six.example/a"], requestTrustFor: "docs.six.example",
      });
      assert(!rawText(spin).includes("整批网址都没被放行") && asked === 3,
        "an over-limit trust request is refused without touching the page budget");
      assert(rawText(spin).includes("不再受理 requestTrustFor"),
        "the second refused trust request closes the trust path for the run");

      // Closed means the parameter is ignored, not that the whole call dies: a
      // handle this session can already read must still read.
      const afterCloseRead = await tool.execute("t25t-after-read", {
        handles: ["https://readable.example/page"], requestTrustFor: "docs.seven.example",
      });
      assert(envelope(afterCloseRead).pages.length === 1,
        "a closed trust path does not block a ticketed handle in the same call");
      const afterClose = await tool.execute("t25t-after", {
        handles: ["https://docs.seven.example/a"], requestTrustFor: "docs.seven.example",
      });
      assert(rawText(afterClose).includes("别再带 requestTrustFor") && asked === 3,
        "a closed trust path falls back to the ordinary no-ticket refusal");
    }

    {
      // A host the user already answered must not become a free infinite retry.
      const provider = new FakeProvider((urls) => pageEnvelope(urls));
      let asked = 0;
      const tool = makeTool(provider, [], [], undefined, async () => { asked++; return false; });
      await tool.execute("t25u1", { handles: ["https://docs.settled.example/a"], requestTrustFor: "docs.settled.example" });
      const repeat1 = await tool.execute("t25u2", { handles: ["https://docs.settled.example/b"], requestTrustFor: "docs.settled.example" });
      assert(rawText(repeat1).includes("没有同意") && !rawText(repeat1).includes("不再受理 requestTrustFor"),
        "the first repeat of a declined host is refused in-band");
      const repeat2 = await tool.execute("t25u2b", { handles: ["https://docs.settled.example/b2"], requestTrustFor: "docs.settled.example" });
      assert(rawText(repeat2).includes("不再受理 requestTrustFor"),
        "asking a settled host over and over closes the trust path");
      const repeat3 = await tool.execute("t25u3", { handles: ["https://docs.settled.example/c"], requestTrustFor: "docs.settled.example" });
      assert(rawText(repeat3).includes("别再带 requestTrustFor"),
        "after that the parameter is ignored and the handle is refused as a plain no-ticket read");
      assert(asked === 1, "a settled host is never asked twice");
    }

    {
      // A credential refresh splices the shared provider array. A read already
      // in flight must finish on the arms it started with, not the new ones.
      await tickets("user", ["https://allowed.example/snapshot"]);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let markStarted: () => void = () => {};
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const oldProvider = new FakeProvider(async (urls) => {
        markStarted();
        await gate;
        return pageEnvelope(urls, "old-generation body");
      }, "exa");
      const newProvider = new FakeProvider((urls) => pageEnvelope(urls, "new-generation body"), "tavily");
      const providers: FetchProvider[] = [oldProvider];
      const tool = createFetchTool({
        store: fetchStore,
        sessionId: session.id,
        providers,
        policy: () => ({ allow: ["allowed.example"], deny: [] }),
      });
      const run = tool.execute("t-snapshot", { handles: ["https://allowed.example/snapshot"] });
      await started;
      providers.splice(0, providers.length, newProvider);
      release();
      const result = await run;
      const body = envelope(result);
      assert(oldProvider.calls.length === 1 && newProvider.calls.length === 0,
        "the in-flight read finished on the generation it started with");
      assert(body.pages[0]?.text === "old-generation body",
        "the page came from the old provider");
      assert(body.providers.map((provider) => provider.id).join(",") === "exa",
        "the reported provider list is the per-call snapshot");
    }

    store.close();
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch {}
  }

  console.log("fetch-tool.test.ts: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
