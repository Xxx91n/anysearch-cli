# AGENTS.md — @anysearch-cli/dsh-plugin

This package is a small Cordis bundle. It plugs DeepSeek Harness (dsh) into anysearch's shared hook code. Since R90 it also registers the five `ans_*` tools through `ctx.tools.register`. What runs inside this package is deliberately small: it only listens to events and declares the tool definitions. Every real capability lives in the anysearch server: hooks talk to the address that server publishes (127.0.0.1:33333 by default), and tool calls go to `ans-mcp` over HTTP at the endpoint resolved on every call: `ANS_MCP_URL`, else the active domain's live discovery record `~/.ans/mcp/<domain>.json`, else `http://127.0.0.1:3001`. `ANS_MCP_URL` must be `http(s)`; a non-loopback endpoint must use `https://` and an explicit `ANS_MCP_KEY` or `ANS_SERVER_TOKEN` (the shared token file is only sent to loopback). The Bearer token is resolved per call as `ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token`; the token file is read-only (never created by the plugin). Hooks stay fail-open (apart from the URL policy), but the tool plane reports an unavailable endpoint or failed request as a clear error instead of an empty result.

## Invariants

- `dependencies` must stay `{}`. Every `@deepseek-ai/*` package is a type-only devDependency. That is how we catch upstream changes: if their types move, this build breaks. ship-gate step 1s fails if any runtime dependency sneaks in.
- `private: false` plus `publishConfig {access:public, provenance:true}` makes the package ready to publish since R80. Still check the packaged shape: `pnpm pack` → `dsh plugin add <tgz>` → `dsh --dump-config`, then look at the layer list.
- `lib/index.js` is a self-contained ESM bundle (esbuild adds a `createRequire` banner, because the bundled CJS hook modules call `require()` and plain ESM rejects those calls). External imports must be `node:*` builtins only.
- Shared hook logic is imported from `@anysearch-cli/plugin` hook modules and bundled at build time. Never re-implement preheat, distill or URL policy here.
- `cordis.patch.yml` uses `- insert:` and restates the whole row. Since R90 it ships one row only, `anysearch-dsh-plugin`. The `mcp-anysearch` bridge row is gone. To bring it back, revert the T4 commit.

## Hook surfaces

- `agent/created` fires for every session source. This plugin acts only when `source === 'startup'`; resume, clear and compact are skipped. It calls `agent.inject()` with the routing card.
- `ctx.systemPrompt` gets a section named `anysearch:routing-card`.
- `tools/pre-execute` applies the URL policy (deny or ask) and injects the early recall lookup text.
- `tools/post-execute` adds a shorter version of the tool output as `additionalContexts`, and sends the project-index write (`POST /index`), awaiting it so the write belongs to the call.
- `tools/result` is unused: the host does not await this notification, so the index write moved into the awaited `tools/post-execute`.

## When something breaks

If the server cannot be reached, hooks allow the call and IPC calls disappear silently. Native tool calls do not return empty results any more: a failed initialize handshake is not cached, so the next call tries again; a transport failure re-reads discovery and re-handshakes once for the next call, never replays the failed request (`ans_chat` can have side effects), and returns a clear error when the endpoint stays unavailable. Both HTTP modes (`--transport http` and `--daemon`) exit after 30 minutes idle by default (`ANS_MCP_IDLE_MS` overrides, including `0` to disable); after an idle exit, once a bridge or the operator brings the daemon back, the next call re-reads discovery and re-handshakes (the failed call itself returns a clear transport error). The plugin does not spawn or ensure a daemon in v1; start one with `ans-mcp --transport http --daemon`. The URL policy is the one exception, and that is on purpose: when it cannot check the URL, it must not silently allow the call (0055). If no policy can be reached and the arguments contain a URL, the answer is `ask` (which becomes deny when there is no approval channel, as in headless runs). The same `ask` applies when the working tree is not a project (no Git root, no `.ans/config.toml`): the policy and the project index belong to a project, so an unknown project means those capabilities are unavailable rather than borrowed from somewhere else. If the upstream tool returns `isError` or an RPC error, the tool call fails. That is also on purpose: errors at the tool-result level stay errors, so never turn them into empty results.

## Tests

`node --import tsx --test` runs them. A mock Cordis ctx plus real localhost stand-ins cover both the anysearch server and the ans-mcp HTTP endpoint (stateless JSON-RPC `initialize`, `notifications/initialized` and `tools/call`). No dsh process is needed.

The tests import `@anysearch-cli/plugin/hooks/*`, which resolves to that package's built `dist/hooks/*.cjs`. Turbo builds them first: `@anysearch-cli/dsh-plugin#test` keeps the upstream-test edge for that reason (see `docs/agents/gate-rules.md`, `### 2. Push`). Running this package's tests on its own needs `pnpm -C apps/plugin run build:hooks` first, or the first import fails with `ERR_MODULE_NOT_FOUND`.
