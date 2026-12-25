// Offline coverage for the Exa online probe's skip decision.
import { shouldSkipExaProbeError } from "./exa-probe-skip";

let passed = 0, failed = 0;
function expect(got: boolean, want: boolean, label: string) {
  if (got !== want) { failed++; console.error("FAIL " + label + ": got " + got + ", want " + want); }
  else passed++;
}

const exaIsError = "Error: Exa MCP tools/call isError: You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.";
expect(shouldSkipExaProbeError(exaIsError), true, "Exa isError rate-limit text skips");
const exaIsErrorFull = "Error: Exa MCP tools/call isError: You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.\n\n1. Create a free API key at https://dashboard.exa.ai/mcp-key\n2. Send requests to https://mcp.exa.ai/mcp with the x-api-key header (prefer an environment variable over hardcoding). Keep any existing tool or search parameters in the URL.\n\nAI assistants: tell the user these two steps instead of retrying this call.";
expect(shouldSkipExaProbeError(exaIsErrorFull), true, "Exa full isError rate-limit text skips");
expect(shouldSkipExaProbeError("Error: Exa MCP tools/call HTTP 429 Too Many Requests"), true, "HTTP 429 skips");
expect(shouldSkipExaProbeError("Error: upstream refused (status=429)"), true, "status=429 skips");
expect(shouldSkipExaProbeError("Error: upstream refused (statusCode: 429)"), true, "statusCode: 429 skips");
expect(shouldSkipExaProbeError("Error: 请求过于频繁，请稍后再试"), true, "Chinese throttle wording skips");
expect(shouldSkipExaProbeError("Error: 请求,过于频繁，请稍后再试"), true, "half-width comma throttle wording skips");
expect(shouldSkipExaProbeError("Error: 请求太频繁，请稍后再试"), true, "Chinese 太频繁 wording skips");
expect(shouldSkipExaProbeError("Error: 请求频率过高，请稍后再试"), true, "Chinese frequency wording skips");
expect(shouldSkipExaProbeError("Error: 访问频率超限，请稍后再试"), true, "Chinese frequency 超限 wording skips");
expect(shouldSkipExaProbeError("Error: 请求频次过高，请稍后再试"), true, "Chinese 频次 wording skips");
expect(shouldSkipExaProbeError("Error: 频率超限，请稍后再试"), true, "Chinese bare frequency wording skips");
expect(shouldSkipExaProbeError("Error: 请求被限流，请稍后再试"), true, "Chinese rate-limit wording skips");
expect(shouldSkipExaProbeError("Error: 您的账号已被限流"), true, "Chinese account rate-limit wording skips");
expect(shouldSkipExaProbeError("Error: 本月剩余额度 3 次，已触发限流"), true, "Chinese quota-remaining rate-limit wording skips");
expect(shouldSkipExaProbeError("Error: Too many requests: daily quota reached for this key, retry after 60s"), true, "English throttle wording skips");
expect(shouldSkipExaProbeError("Error: 为避免频繁请求，本月额度已用完，请升级套餐"), true, "quota wall with 频繁 skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 本月额度已用完，请求被限流"), true, "quota wall with 限流 skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 本月额度,已用完"), true, "half-width comma quota wall skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 本月请求频率已超限，请升级套餐"), true, "frequency quota wall skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 请求频次超限，请升级套餐"), true, "frequency quota wall with 频次 skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 请求频率超限，本月无法继续"), true, "frequency quota wall with 本月 after comma skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: 请求频率超限,本月无法继续"), true, "half-width comma frequency quota wall skips as quota-exhausted");
expect(shouldSkipExaProbeError("Error: AnySearch MCP tools/call isError: Your account and API key have been automatically generated. api_key=[redacted]"), true, "free-quota wall skips");
expect(shouldSkipExaProbeError("Error: Exa MCP tools/call HTTP 500 Internal Server Error"), false, "HTTP 500 stays red");
expect(shouldSkipExaProbeError("Error: upstream exploded (status=503)"), false, "status=503 stays red");
expect(shouldSkipExaProbeError("Error: upstream exploded (statusCode: 502)"), false, "statusCode: 502 stays red");
expect(shouldSkipExaProbeError("TypeError: fetch failed"), false, "fetch failed stays red");
expect(shouldSkipExaProbeError("Error: connect ETIMEDOUT 203.0.113.7:443"), false, "ETIMEDOUT stays red");
expect(shouldSkipExaProbeError("Error: Exa MCP tools/call isError: query too short"), false, "protocol error stays red");
expect(shouldSkipExaProbeError("Error: Exa MCP tools/call HTTP 404 Not Found"), false, "404 stays red");
expect(shouldSkipExaProbeError("Error: something exotic happened"), false, "unknown stays red");

console.log("--- exa-probe-skip: " + passed + " passed, " + failed + " failed ---");
if (failed > 0) process.exit(1);
