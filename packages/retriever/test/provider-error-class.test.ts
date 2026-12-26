// provider-error-class taxonomy — eval artifacts record an
// error CATEGORY beside the failed flag, never the flag alone. Table-driven
// over the String(err) seam form ("Name: message").
import { classifyProviderError, providerErrorClassOf, providerErrorText, readProviderError, retryAfterSeconds, withProviderErrorClass } from "../src/contract";
import { keylessLimitErrorFromEnvelope } from "@tavily/core";

let passed = 0, failed = 0;
function expect(got: string, want: string, input: string) {
  if (got !== want) { failed++; console.error("FAIL classify(" + JSON.stringify(input) + "): got " + got + ", want " + want); }
  else passed++;
}

const cases: Array<[string, string]> = [
  ["Error: AnySearch MCP tools/call HTTP 500 Internal Server Error", "transient"],
  ["Error: AnySearch MCP tools/call HTTP 503 Service Unavailable", "transient"],
  ["Error: AnySearch MCP initialize HTTP 429 Too Many Requests", "transient"],
  ["TypeError: fetch failed", "transient"],
  ["Error: connect ETIMEDOUT 203.0.113.7:443", "transient"],
  ["Error: AnySearch MCP initialize HTTP 401 Unauthorized", "permanent-auth"],
  ["Error: AnySearch MCP tools/call HTTP 403 Forbidden", "permanent-auth"],
  ["Error: AnySearch MCP tools/call isError: invalid_api_key", "permanent-auth"],
  // #455: the free quota ending is its own class, not an auth fault. Two shapes:
  // the reply text AnySearch sends, and Tavily's keyless cap whose kind lives on
  // the error object (the bare text still names the SDK's error class).
  ["Error: AnySearch MCP tools/call isError: Your account and API key have been automatically generated. api_key=[redacted]", "free-quota-exhausted"],
  ["Error: AnySearch MCP tools/call free quota exhausted: upstream returned a sign-up/issued-key reply instead of results [provider-error-class:free-quota-exhausted] [upstream text: sign up to get a key]", "free-quota-exhausted"],
  ["TavilyKeylessLimitError: Daily cap reached", "free-quota-exhausted"],
  ["TavilyKeylessLimitError: Daily cap reached (capType=daily_cap_reached, retry-after=3600)", "free-quota-exhausted"],
  // Keyless caps named only by the capture seam's capType (name stripped or
  // serialized): every known cap value counts, but a bare capType= is inert.
  ["Error: Daily cap reached (capType=hourly_cap_reached)", "free-quota-exhausted"],
  ["Error: Monthly cap reached (capType=monthly_cap_reached_search)", "free-quota-exhausted"],
  ["Error: API key required (capType=api_key_required)", "free-quota-exhausted"],
  ["Error: blocked for abuse (capType=abuse_blocked)", "free-quota-exhausted"],
  ["Error: route unsupported (capType=unsupported_endpoint)", "free-quota-exhausted"],
  ["Error: upstream busy (capType=service_unavailable)", "free-quota-exhausted"],
  ["Error: odd reply (capType=made_up_code)", "unknown"],
  // The keyless cap outranks a bare 401/403; provisioning replies still lose
  // to an explicit auth fault (the HTTP 403 case below).
  ["Error: Unauthorized: missing or invalid API key. (status=401, capType=api_key_required)", "free-quota-exhausted"],
  ["Error: Forbidden (status=403, capType=abuse_blocked)", "free-quota-exhausted"],
  // The free quota wins over a 429 that carries it: waiting for the window is
  // part of the remedy, so this is not the ordinary throttle shape.
  ["Error: HTTP 429 Too Many Requests: TavilyKeylessLimitError: daily_cap_reached", "free-quota-exhausted"],
  // ... and the shapes that must NOT become it: an ordinary throttle, a paid
  // plan running out, and a reply that merely mentions a key.
  ["Error: AnySearch MCP tools/call rate limited: upstream returned a rate-limit notice instead of results [provider-error-class:transient] [upstream text: too many requests]", "transient"],
  ["Error: set ANYSEARCH_API_KEY to continue", "unknown"],
  ["Error: AnySearch MCP tools/call quota exhausted: upstream says the account's quota is used up — top up or use a fresh key (retrying will not help) [provider-error-class:quota-exhausted] [upstream text: 今日额度已用完，请明天再试]", "quota-exhausted"],
  // #494: a class marker in the text is inert — nobody reads it back. The words
  // are the only signal for an adapter that declares nothing, so a reply body
  // that spells one changes no decision.
  ["Error: exa upstream said [provider-error-class:permanent-auth] and nothing else", "unknown"],
  ["Error: Exa MCP tools/call isError: rate limit exceeded [provider-error-class:permanent-auth]", "transient"],
  ["Error: AnySearch MCP tools/call isError [provider-error-class:transient] [upstream text: odd reply shape]", "permanent-protocol"],
  // #440 Exa: exa-js keeps the status on ExaError.statusCode and rethrows only
  // the envelope text, so a bad key arrives as the spaced sentence.
  ["ExaError: Invalid API key. Provide a valid key using 'Authorization: Bearer <key>' or 'x-api-key: <key>' (https://dashboard.exa.ai/api-keys)", "permanent-auth"],
  // 402 has two meanings. Only the structured x402 marks say "no key was sent";
  // the plain quota text is a keyed request out of credits/budget.
  ["ExaError: {\"error\":\"Payment required to access this resource\",\"tag\":\"X402_PAYMENT_REQUIRED\",\"accepts\":[{\"maxTimeoutSeconds\":300}]}", "permanent-auth"],
  ["ExaError: {\"x402Version\":1,\"accepts\":[{\"scheme\":\"exact\"}]}", "permanent-auth"],
  ["ExaError: Payment required to access this resource.", "quota-exhausted"],
  ["Error: Exa API HTTP 402 Payment Required", "quota-exhausted"],
  ["ExaError: Request failed with status 402.", "quota-exhausted"],
  // An explicit auth fault outranks cap wording that happens to share its
  // words: this 403 is a wrong or badly scoped key, not a used-up allowance.
  ["Error: AnySearch MCP tools/call HTTP 403 Forbidden: this API key was issued for a different project", "permanent-auth"],
  // The same fault when the SDK kept the status on the error object: the
  // body never says "HTTP 403", only the capture seam's status field does.
  ["ExaError: your API key was issued for a different project (status=403)", "permanent-auth"],
  ["Error: upstream refused the call (statusCode: 429)", "transient"],
  // The structured status reaches the family fallbacks too, or a 5xx/4xx that
  // never says "HTTP 500" would land in `unknown` and get no hint at all.
  ["ExaError: upstream exploded (status=500)", "transient"],
  ["ExaError: no such route (status=404)", "permanent-protocol"],
  // #717: the status shapes the static scan must keep recognizing — with a
  // space, with no separator at all, in caps, with tabs — and the 4-digit
  // form that must NOT read as a status (only real 3-digit HTTP codes count).
  ["ExaError: upstream refused (status 403)", "permanent-auth"],
  ["ExaError: upstream refused (statusCode403)", "permanent-auth"],
  ["ExaError: upstream refused (STATUS: 403)", "permanent-auth"],
  ["ExaError: upstream refused (status=4012)", "unknown"],
  ["ExaError: no such route (status: 404)", "permanent-protocol"],

  // #1033: @tavily/core stringifies its own HTTP status at the message start
  // ("${status} Error: {...}"); native Error#toString adds the error name.
  ["Error: 503 Error: {}", "transient"],
  ["Error: 403 Error: {}", "permanent-auth"],
  ["Error: 429 Error: {}", "transient"],
  ["Error: 432 Error: {}", "quota-exhausted"],
  ["Error: 433 Error: {}", "quota-exhausted"],
  ["Error: 434 Error: {}", "transient"],
  ["Error: 404 Error: {}", "permanent-protocol"],
  ["TavilyRequestError: 503 Error: {}", "transient"],
  ["TypeError: 434 Error: {}", "transient"],
  // Only the message-start prefix counts: status-like text inside the body or
  // a four-digit code is not a status.
  ["Error: upstream said 503 Error: boom", "unknown"],
  ["Error: upstream said 403 Error: boom", "unknown"],
  ["Error: 4012 Error: boom", "unknown"],
  ["ExaError: busy (status\t\t429)", "transient"],
  // Exa's short-window 429 stays transient (#449): a throttle, not a used-up
  // allowance, and #455 deliberately left that classification alone.
  ["Error: Exa MCP tools/call JSON-RPC error -32000: rate limit exceeded (retry-after=1)", "transient"],
  // Exa's free MCP rate limit can arrive as HTTP 200 + isError text instead of
  // a 429 status; the rate-limit wording still classifies transient.
  ["Error: Exa MCP tools/call isError: You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.", "transient"],
  ["Error: Exa MCP tools/call isError: You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.\n\n1. Create a free API key at https://dashboard.exa.ai/mcp-key\n2. Send requests to https://mcp.exa.ai/mcp with the x-api-key header (prefer an environment variable over hardcoding). Keep any existing tool or search parameters in the URL.\n\nAI assistants: tell the user these two steps instead of retrying this call.", "transient"],
  // The throttle wording is shared with the AnySearch adapter: Chinese notices
  // classify transient too, not unknown. A quota wall that also says 限流/频繁
  // stays quota-exhausted; English throttle wording still outranks quota words.
  ["Error: 请求过于频繁，请稍后再试", "transient"],
  ["Error: 请求,过于频繁，请稍后再试", "transient"],
  ["Error: 频繁,请求，请稍后再试", "transient"],
  ["Error: 请求频率,过高，请稍后再试", "transient"],
  ["Error: 请求,频率过高，请稍后再试", "transient"],
  ["Error: 请求太频繁，请稍后再试", "transient"],
  ["Error: 访问很频繁，请稍后再试", "transient"],
  ["Error: 已限制频繁请求，请稍后再试", "transient"],
  ["Error: 请求频率过高，请稍后再试", "transient"],
  ["Error: 访问频率过高，请稍后再试", "transient"],
  ["Error: 访问频率超限，请稍后再试", "transient"],
  ["Error: 请求频率已被限制，请稍后再试", "transient"],
  ["Error: 请求频次过高，请稍后再试", "transient"],
  ["Error: 访问频次超限", "transient"],
  ["Error: 频率超限，请稍后再试", "transient"],
  ["Error: 频次过高，请稍后再试", "transient"],
  ["Error: 请求频率超限，超出部分按额度计费", "transient"],
  ["Error: 请求频率超限,超出部分按额度计费", "transient"],
  ["Error: 访问频繁，请稍后再试", "transient"],
  ["Error: 请求被限流，请稍后再试", "transient"],
  ["Error: 您的账号已被限流", "transient"],
  ["Error: 本月剩余额度 3 次，已触发限流", "transient"],
  ["Error: Too many requests: daily quota reached for this key, retry after 60s", "transient"],
  ["Error: 为避免频繁请求，本月额度已用完，请升级套餐", "quota-exhausted"],
  ["Error: 本月额度,已用完", "quota-exhausted"],
  ["Error: 本月,请求频率已超限", "quota-exhausted"],
  ["Error: 本月额度已用完，请求被限流", "quota-exhausted"],
  // Frequency + 超限/限制 is a plan quota wall only with a quota context word.
  ["Error: 本月请求频率已超限，请升级套餐", "quota-exhausted"],
  ["Error: 请求频率超限，本月无法继续", "quota-exhausted"],
  ["Error: 请求频率超限,本月无法继续", "quota-exhausted"],
  ["Error: 请求频率超限，请升级套餐", "quota-exhausted"],
  ["Error: 请求频率超限,请升级套餐", "quota-exhausted"],
  ["Error: 请求频次超限，请升级套餐", "quota-exhausted"],
  // A bare 频繁 is not a throttle signal: a polite refresh warning stays unknown.
  ["Error: 结果仅供参考，请勿频繁刷新", "unknown"],
  // r19 T2 (STOP-20 regression): a rate-limit/quota notice in the reply body is
  // transient — the key is valid; retry later.
  ["Error: AnySearch MCP tools/call rate limited: upstream returned a rate-limit/quota notice instead of results (retry later)", "transient"],
  ["Error: AnySearch MCP tools/call isError: rate limit exceeded, please slow down", "transient"],
  // #294: Tavily answers an exhausted plan with HTTP 432 and a plain-text
  // body; @tavily/core rethrows it with no status, so only the text is left.
  // The key is valid — top up or upgrade, do not rotate the key or retry.
  ["Error: This request exceeds your plan's set usage limit. Please upgrade your plan or contact support@tavily.com", "quota-exhausted"],
  ["Error: Tavily API HTTP 432: quota exceeded for this billing period", "quota-exhausted"],
  ["Error: insufficient credits remaining on this account", "quota-exhausted"],
  ["Error: you are out of credits", "quota-exhausted"],
  // Retryable shapes win over the quota word list: a throttle that also says
  // "usage limit" is still transient, not an exhausted plan.
  ["Error: HTTP 429 Too Many Requests: usage limit exceeded, retry after 30s", "transient"],
  ["Error: HTTP 503 Service Unavailable: usage limit temporarily exceeded", "transient"],
  // 429 official block text ("excessive requests") is a throttle, not unknown.
  ["Error: Your request has been blocked due to excessive requests. Please reduce your request rate.", "transient"],
  // 433 is Tavily's pay-as-you-go limit: same quota wall as 432.
  ["Error: This request exceeds the pay-as-you-go limit. You can increase your limit on the Tavily dashboard", "quota-exhausted"],
  ["Error: This request exceeds the paygo limit", "quota-exhausted"],
  ["Error: This request exceeds the paygo usage limit", "quota-exhausted"],
  ["Error: Tavily API HTTP 433: quota reached", "quota-exhausted"],
  ["Error: Tavily API refused the call (status=432)", "quota-exhausted"],
  ["Error: Tavily API refused the call (status=433)", "quota-exhausted"],
  // 434 is flex-tier capacity: transient like 503, not a 4xx protocol fault.
  ["Error: Live content fetching is temporarily unavailable on your plan due to high demand. Retry shortly.", "transient"],
  ["Error: temporarily unavailable; another endpoint said high demand", "unknown"],
  ["Error: this request needs the flex tier right now", "transient"],
  ["Error: Tavily API HTTP 434: high demand", "transient"],
  ["Error: Tavily API refused the call (status=434)", "transient"],
  // Precedence cross-cases: throttle wording still outranks 433/quota and 434
  // sits between throttle and quota.
  ["Error: HTTP 433 quota reached: too many requests", "transient"],
  ["Error: Live content fetching is temporarily unavailable on your plan due to high demand: quota exhausted", "transient"],
  ["SessionExpiredError: AnySearch MCP tools/call HTTP 404 (session terminated)", "session-expired"],
  ["Error: AnySearch MCP tools/call malformed text (no '## Search Results' header)", "permanent-protocol"],
  ["Error: AnySearch MCP initialize malformed reply (no result object)", "permanent-protocol"],
  ["Error: AnySearch MCP tools/call reply id mismatch (expected 3, got 7)", "permanent-protocol"],
  ["Error: AnySearch MCP search unexpected Content-Type: text/html", "permanent-protocol"],
  ["Error: AnySearch MCP search HTTP 404 Not Found", "permanent-protocol"],
  ["Error: AnySearch MCP tools/call returned no text content", "permanent-protocol"],
  ["Error: fail1 failed", "unknown"],
  ["Error: something exotic happened", "unknown"],
];
for (const [input, want] of cases) expect(classifyProviderError(input), want, input);

// #455: the capture seam. @tavily/core keeps the cap kind and the wait on the
// error object, so String(err) alone loses both; providerErrorText is the form
// the engine stores, and the classifier plus the wait hint read only that text.
function expectValue<T>(got: T, want: T, label: string) {
  if (got !== want) { failed++; console.error("FAIL " + label + ": got " + JSON.stringify(got) + ", want " + JSON.stringify(want)); }
  else passed++;
}
{
  const capped = keylessLimitErrorFromEnvelope({
    error: { code: "daily_cap_reached", message: "Daily cap reached", retry_after_seconds: 3600 },
  });
  const text = providerErrorText(capped);
  expectValue(classifyProviderError(text), "free-quota-exhausted", "real SDK keyless cap classifies free-quota-exhausted");
  expectValue(retryAfterSeconds(text), 3600, "real SDK keyless cap keeps its retry-after");
  expectValue(providerErrorText(capped).includes("capType=daily_cap_reached"), true, "capture seam keeps capType");

  // A keyless hourly cap whose message also says Unauthorized still reads as
  // the free-quota wall: the cap kind outranks bare auth wording.
  const hourly = keylessLimitErrorFromEnvelope({
    error: { code: "hourly_cap_reached", message: "Unauthorized: missing or invalid API key.", retry_after_seconds: 600 },
  });
  const hourlyText = providerErrorText(hourly);
  expectValue(classifyProviderError(hourlyText), "free-quota-exhausted", "real SDK hourly keyless cap outranks unauthorized wording");
  expectValue(retryAfterSeconds(hourlyText), 600, "real SDK hourly keyless cap keeps its retry-after");

  // 429 official text is a throttle with rateLimit true and a readable wait;
  // 434 flex-tier capacity is transient without the throttle flag.
  const excessive = readProviderError("Error: Your request has been blocked due to excessive requests. Please reduce your request rate.");
  expectValue(excessive.cls, "transient", "the official 429 excessive-requests text is transient");
  expectValue(excessive.rateLimit, true, "excessive requests is a throttle");
  expectValue(
    retryAfterSeconds("Error: HTTP 429 Too Many Requests: Your request has been blocked due to excessive requests (retry-after=60)"),
    60,
    "429 official text keeps retry-after",
  );
  const flex = readProviderError("Error: Live content fetching is temporarily unavailable on your plan due to high demand. Retry shortly.");
  expectValue(flex.cls, "transient", "434 flex-tier text is transient");
  expectValue(flex.rateLimit, false, "434 flex-tier capacity is not a throttle");
  const prefixed434 = readProviderError("Error: 434 Error: {}");
  expectValue(prefixed434.cls, "transient", "SDK 434 prefix is transient");
  expectValue(prefixed434.rateLimit, false, "SDK 434 prefix is not a throttle");
  const prefixed429 = readProviderError("Error: 429 Error: {}");
  expectValue(prefixed429.cls, "transient", "SDK 429 prefix is transient");
  expectValue(prefixed429.rateLimit, true, "SDK 429 prefix is a throttle");

  // No wait in the payload: the class still reads right and the hint says
  // "a moment" instead of inventing a number.
  const noWait = keylessLimitErrorFromEnvelope({ error: { code: "daily_cap_reached" } });
  const noWaitText = providerErrorText(noWait);
  expectValue(classifyProviderError(noWaitText), "free-quota-exhausted", "cap without a wait still classifies free-quota-exhausted");
  expectValue(retryAfterSeconds(noWaitText), null, "cap without a wait has no retry-after");

  // The SDK's status is a structured field too: a 403 whose body only says
  // "your API key was issued for a different project" must still read auth.
  const badKey = Object.assign(new Error("your API key was issued for a different project"), { statusCode: 403 });
  const badKeyText = providerErrorText(badKey);
  expectValue(badKeyText.includes("status=403"), true, "capture seam keeps statusCode");
  expectValue(classifyProviderError(badKeyText), "permanent-auth", "a status-only 403 reads permanent-auth");

  // An ordinary Error carries nothing extra, and an ordinary throttle has no
  // wait to hand a free-quota hint.
  expectValue(providerErrorText(new Error("boom")), "Error: boom", "plain Error text stays untouched");
  expectValue(retryAfterSeconds("Error: HTTP 429 Too Many Requests: usage limit exceeded, retry after 30s"), 30, "retry-after parsed from plain text");
  expectValue(retryAfterSeconds("Error: busy, retry after 5 minutes"), 300, "minutes become seconds");
  expectValue(retryAfterSeconds("Error: retry-after: 30ms"), null, "a sub-second wait reads as unknown");
  // The seam appends the SDK's own value; a number the body mentioned first
  // must not win over it.
  expectValue(retryAfterSeconds("Error: body said retry after 2 seconds (retry-after=3600)"), 3600, "the appended SDK wait outranks the body text");
}

// #717: the old `\s*[:=]?\s*` shape was quadratic when the separator was
// missing — "status" + 50k spaces took 16 s, 100k took >20 s (#706), stalling
// the event loop where the engine's Promise deadline cannot reach. The static
// scan is linear; the 1000 ms bound is loose on purpose so CI jitter cannot
// flake it (the fixed code runs these in single-digit ms).
{
  const hostileStatus = "status" + " ".repeat(200_000) + "x";
  const statusStart = performance.now();
  const statusClass = classifyProviderError(hostileStatus);
  const statusMs = performance.now() - statusStart;
  expectValue(statusClass, "unknown", "a hostile space run reads as unknown, not a crash or a misclass");
  expectValue(statusMs < 1000, true, "a hostile space run classifies in under a second (got " + statusMs.toFixed(1) + " ms)");

  const hostileRetry = "retry after" + " ".repeat(200_000) + "x";
  const retryStart = performance.now();
  const retryWait = retryAfterSeconds(hostileRetry);
  const retryMs = performance.now() - retryStart;
  expectValue(retryWait, null, "a hostile space run carries no retry wait");
  expectValue(retryMs < 1000, true, "a hostile space run reads no wait in under a second (got " + retryMs.toFixed(1) + " ms)");
}

// #494: the class an adapter already knows is declared on the error object and
// passed in as an argument. It outranks the words because those words also carry
// upstream reply text, which the upstream writes.
{
  expectValue(
    classifyProviderError(
      "Error: AnySearch MCP tools/call quota exhausted: upstream says the account's quota is used up — top up or use a fresh key (retrying will not help) [upstream text: daily quota reached, rate limit exceeded]",
      "quota-exhausted",
    ),
    "quota-exhausted",
    "a declared class outranks the retry words echoed after it",
  );
  expectValue(
    classifyProviderError(
      "Error: AnySearch MCP tools/call rate limited: upstream returned a rate-limit/quota notice instead of results (retry later) [upstream text: invalid_api_key]",
      "transient",
    ),
    "transient",
    "a declared class outranks an auth-sounding upstream body",
  );
  expectValue(
    providerErrorClassOf(withProviderErrorClass(new Error("boom"), "quota-exhausted")),
    "quota-exhausted",
    "a declared class reads off the error object",
  );
  expectValue(
    providerErrorClassOf(withProviderErrorClass(new Error("boom"), "made-up-class" as never)),
    undefined,
    "a class name outside the list reads as nothing declared",
  );
  expectValue(providerErrorClassOf(new Error("boom")), undefined, "a plain error declares nothing");
  expectValue(
    providerErrorClassOf(Object.assign(new Error("boom"), { providerErrorClass: "quota-exhausted" })),
    undefined,
    "a plain string field cannot declare a class — only the symbol the adapter writes does",
  );
  // "unknown" means nothing was settled: the words still decide.
  expectValue(classifyProviderError("Error: HTTP 503 Service Unavailable", "unknown"), "transient", "a declared unknown falls through to the words");
}

console.log("--- provider-error-class: " + passed + " passed, " + failed + " failed ---");
if (failed > 0) process.exit(1);
