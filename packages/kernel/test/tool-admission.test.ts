// #972: the trust decision for one tool call, without a PI session.
//
// These tests import the extracted module directly — no pi-runtime, so no
// pi-ai/pi-coding-agent load — and drive it with a fake policy, a fake human
// adapter and a fake HITL sink. The contract under test is the order:
// saturation → domain re-read → fetch short-circuit → deny over every host →
// the user's own text → human → HITL.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { UrlPolicy } from "@anysearch-cli/store";
import {
  BUILTIN_SEARCH_TOOL,
  createToolAdmission,
  resolveFetchRegistration,
  type BlockedUrlRecord,
  type ToolAdmissionDeps,
  type ToolCallVerdict,
} from "../src/tool-admission";
import { BUILTIN_FETCH_TOOL } from "../src/fetch-tool";

function policy(over: Partial<UrlPolicy> = {}): UrlPolicy {
  return {
    allow: [],
    deny: [],
    policyVersion: "test",
    envHostsIgnored: false,
    envHostsApplied: 0,
    ...over,
  };
}

function admission(over: Partial<ToolAdmissionDeps> = {}) {
  const asked: string[] = [];
  const queued: BlockedUrlRecord[] = [];
  const warnings: string[] = [];
  const state = { envWarned: false };
  const admit = createToolAdmission({
    readPolicy: () => policy(),
    fetchRegistered: false,
    saturation: { exhausted: () => false, reason: () => "" },
    ask: async (url) => {
      asked.push(url);
      return "no";
    },
    enqueue: (record) => queued.push(record),
    warn: (message) => warnings.push(message),
    state,
    ...over,
  });
  return { admit, asked, queued, warnings, state };
}

test("deny is decided over every host before any host is asked about", async () => {
  const { admit, asked, queued } = admission({
    readPolicy: () => policy({ allow: ["ok.example"], deny: ["bad.example"] }),
  });
  const verdict = await admit({
    toolName: "probe_fetch",
    userText: "",
    input: { urls: ["https://ask.example/a", "https://bad.example/b"] },
  });
  assert.deepEqual(verdict, {
    block: true,
    reason: "URL rejected by trust boundary: https://bad.example/b",
    terminate: true,
  });
  assert.deepEqual(asked, [], "the ask host is never reached");
  assert.deepEqual(queued, [], "a denied host is not queued for review");
});

test("a URL the user typed authorizes its host without asking", async () => {
  const { admit, asked, queued } = admission({ readPolicy: () => policy({ allow: ["ok.example"] }) });
  const verdict = await admit({
    toolName: "probe_fetch",
    userText: "please open https://user.example/page and summarize it",
    input: { url: "https://user.example/page" },
  });
  assert.equal(verdict, undefined);
  assert.deepEqual(asked, []);
  assert.deepEqual(queued, []);
});

test("an ask host with no yes is blocked, terminated, and queued", async () => {
  const { admit, asked, queued } = admission({ readPolicy: () => policy({ allow: ["ok.example"] }) });
  const verdict = await admit({
    toolName: "probe_fetch",
    userText: "",
    input: { url: "https://queued.example/x" },
  });
  assert.deepEqual(verdict, {
    block: true,
    reason: "Blocked retrieved-derived URL https://queued.example/x (queued for `ans hitl review`)",
    terminate: true,
  });
  assert.deepEqual(asked, ["https://queued.example/x"]);
  assert.deepEqual(queued, [{
    url: "https://queued.example/x",
    host: "queued.example",
    toolName: "probe_fetch",
    reason: "retrieved-derived URL blocked pending human review",
  }]);
});

test("a human yes lets the ask host through", async () => {
  const { admit, asked, queued } = admission({
    readPolicy: () => policy({ allow: ["ok.example"] }),
    ask: async (url) => {
      asked.push(url);
      return "yes";
    },
  });
  const verdict = await admit({
    toolName: "probe_fetch",
    userText: "",
    input: { url: "https://allowed-once.example/x" },
  });
  assert.equal(verdict, undefined);
  assert.deepEqual(asked, ["https://allowed-once.example/x"]);
  assert.deepEqual(queued, []);
});

test("cancelling the run during confirmation blocks without queueing", async () => {
  const controller = new AbortController();
  let askSignal: AbortSignal | undefined;
  const started = Promise.withResolvers<void>();
  const { admit, queued } = admission({
    readPolicy: () => policy({ allow: ["ok.example"] }),
    ask: async (_url, signal) => {
      askSignal = signal;
      started.resolve();
      if (!signal) return "cannot-ask";
      if (!signal.aborted) {
        const stopped = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => stopped.resolve(), { once: true });
        await stopped.promise;
      }
      return "cannot-ask";
    },
  });
  const call = admit({
    toolName: "probe_fetch",
    userText: "",
    input: { url: "https://slow.example/x" },
    signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  const verdict = await call;
  assert.equal(askSignal, controller.signal, "the prompt receives the run's signal");
  assert.deepEqual(verdict, {
    block: true,
    reason: "URL confirmation cancelled: https://slow.example/x",
    terminate: true,
  });
  assert.deepEqual(queued, [], "a cancelled confirmation must not leave a HITL row");
});

test("an already-cancelled run never asks and queues nothing", async () => {
  const { admit, queued } = admission({
    readPolicy: () => policy({ allow: ["ok.example"] }),
    ask: async () => {
      assert.fail("a cancelled run must not ask");
    },
  });
  const verdict = await admit({
    toolName: "probe_fetch",
    userText: "",
    input: { url: "https://never-asked.example/x" },
    signal: AbortSignal.abort(),
  });
  assert.deepEqual(verdict, {
    block: true,
    reason: "URL confirmation cancelled: https://never-asked.example/x",
    terminate: true,
  });
  assert.deepEqual(queued, []);
});

test("the URL policy is read on every call, not captured", async () => {
  let reads = 0;
  const { admit } = admission({
    readPolicy: () => (++reads === 1 ? policy() : policy({ deny: ["late.example"] })),
  });
  const input = { url: "https://late.example/a" };
  const first = await admit({ toolName: "probe_fetch", userText: "", input });
  assert.equal(first, undefined, "the first policy allows the host");
  const second = await admit({ toolName: "probe_fetch", userText: "", input });
  assert.equal(second?.terminate, true, "the reloaded policy denies the same host");
  assert.match(second?.reason ?? "", /URL rejected by trust boundary/);
  assert.equal(reads, 2);
});

test("the built-in fetch tool admits its own handles, even a denied host", async () => {
  const { admit, asked } = admission({
    fetchRegistered: true,
    readPolicy: () => policy({ deny: ["bad.example"] }),
  });
  const verdict = await admit({
    toolName: BUILTIN_FETCH_TOOL,
    userText: "",
    input: { url: "https://bad.example/x" },
  });
  assert.equal(verdict, undefined);
  assert.deepEqual(asked, []);
});

test("an unregistered fetch tool still goes through the generic scan", async () => {
  const { admit, queued } = admission({
    fetchRegistered: false,
    readPolicy: () => policy({ allow: ["ok.example"] }),
  });
  const verdict = await admit({
    toolName: BUILTIN_FETCH_TOOL,
    userText: "",
    input: { url: "https://host-tool.example/x" },
  });
  assert.equal(verdict?.block, true);
  assert.equal(queued.length, 1, "the host's own `fetch` tool is not trusted by name");
});

test("a saturated search run blocks further search calls with that reason", async () => {
  const { admit } = admission({
    saturation: { exhausted: () => true, reason: () => "Search stopped: no new results" },
  });
  const verdict = await admit({ toolName: BUILTIN_SEARCH_TOOL, userText: "", input: { query: "again" } });
  assert.deepEqual(verdict, { block: true, reason: "Search stopped: no new results" });
});

test("the domain re-read runs after saturation and its verdict wins", async () => {
  let probes = 0;
  const probeVerdict: ToolCallVerdict = { block: true, reason: "domain gone", terminate: true };
  const { admit } = admission({
    saturation: { exhausted: () => true, reason: () => "Search stopped: cap" },
    probeDomain: () => {
      probes++;
      return probeVerdict;
    },
  });
  const verdict = await admit({ toolName: BUILTIN_SEARCH_TOOL, userText: "", input: { query: "q" } });
  assert.deepEqual(verdict, { block: true, reason: "Search stopped: cap" });
  assert.equal(probes, 0, "a saturated search does not touch the domain file");

  const second = await admit({ toolName: "probe_search", userText: "", input: { query: "q" } });
  assert.deepEqual(second, probeVerdict);
  assert.equal(probes, 1);
});

test("the ignored-env notice is printed once and says how to opt in", async () => {
  const { admit, warnings, state } = admission({
    readPolicy: () => policy({ envHostsIgnored: true }),
  });
  await admit({ toolName: "probe_search", userText: "", input: {} });
  await admit({ toolName: "probe_search", userText: "", input: {} });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ANS_URL_ALLOWLIST ignored; set ANS_ALLOW_ENV_OVERRIDE=1 to opt in/);
  assert.equal(state.envWarned, true);
});

test("fetch registration names the one missing half", () => {
  const warned: Array<[string, string]> = [];
  const warn = (key: string, message: string) => { warned.push([key, message]); };

  assert.equal(resolveFetchRegistration({
    state: { registered: true, allowed: true, collision: false },
    hasProviders: true,
    warn,
  }), true);
  assert.deepEqual(warned, [], "a registered tool warns about nothing");

  assert.equal(resolveFetchRegistration({
    state: { registered: false, allowed: false, collision: false },
    hasProviders: true,
    warn,
  }), false);
  assert.equal(warned.at(-1)?.[0], "fetch:domain");

  assert.equal(resolveFetchRegistration({
    state: { registered: false, allowed: true, collision: true },
    hasProviders: true,
    warn,
  }), false);
  assert.equal(warned.at(-1)?.[0], "fetch:collision");

  assert.equal(resolveFetchRegistration({
    state: { registered: false, allowed: true, collision: false },
    hasProviders: true,
    warn,
  }), false);
  assert.equal(warned.at(-1)?.[0], "fetch:wiring");

  assert.equal(resolveFetchRegistration({
    state: { registered: false, allowed: true, collision: false },
    hasProviders: false,
    warn,
  }), false);
  assert.equal(warned.at(-1)?.[0], "fetch:source");
});
