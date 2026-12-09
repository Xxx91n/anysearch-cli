// PI contract group, boundary 3 of 6 (#910; decision #899).
//
// Locks the extension event payloads anysearch reads, and the separate output
// mapping #899 asks for (PI session events -> this product's `text` /
// `tool_call` / `tool_result` / `search` / `search_result`):
//   - `context`: `messages` is the conversation without system messages; a
//     returned `{ messages }` is what the next request carries;
//   - `context_with_system`: the full transcript, system messages included;
//   - `tool_call`: `toolName`, `toolCallId` and a mutable `input` object;
//     `{ block, reason }` stops execution and reaches the model as the error;
//   - `message_end`: the finalized message, with its role and usage;
//   - `session_before_compact`: `preparation.messagesToSummarize` and
//     `preparation.turnPrefixMessages` are the mutable arrays anysearch filters;
//   - real session events map to the output event shapes the CLI consumes.
//
// Each case asserts only the fields a consumer reads; no event is snapshotted.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  createContractHarness,
  contractReply,
  contractRetriever,
  contractTool,
  drainEvents,
  expectAtLeast,
  expectIncludes,
  expectSame,
  expectTrue,
  sequenceStream,
  transcriptText,
} from "./helpers/pi-contract";
import { makeDomain, makeRuntime } from "./helpers/runtime";
import { TEST_MODEL_DESCRIPTOR } from "./helpers/model";

function eventOfType(events: any[], type: string): any {
  return events.find((event) => event?.type === type);
}

test("context carries messages without system, and its return reaches the request", async () => {
  const contextEvents: any[] = [];
  const systemEvents: any[] = [];
  const extension: ExtensionFactory = (pi) => {
    pi.on("context", (event) => {
      contextEvents.push(event);
      return {
        messages: [
          ...event.messages,
          { role: "user", content: [{ type: "text", text: "CONTRACT-CONTEXT-INJECTION" }], timestamp: Date.now() },
        ],
      } as any;
    });
    pi.on("context_with_system", (event) => {
      systemEvents.push(event);
      return { messages: event.messages } as any;
    });
  };

  const harness = await createContractHarness({
    extension,
    stream: sequenceStream(contractReply("context answer")),
  });
  try {
    await harness.session.prompt("ask the context probe", { expandPromptTemplates: false });

    expectSame("the context event ran once", contextEvents.length, 1);
    const context = contextEvents[0];
    expectSame("context event type", context?.type, "context");
    expectSame("context messages is an array", Array.isArray(context?.messages), true);
    expectTrue("context messages carry roles",
      (context?.messages ?? []).every((message: any) => typeof message?.role === "string"));
    expectTrue("context messages exclude system transcripts",
      !(context?.messages ?? []).some((message: any) => message?.role === "system"));
    expectIncludes("the injected message reached the request",
      transcriptText(harness.calls[0]?.context), "CONTRACT-CONTEXT-INJECTION");

    expectSame("the context_with_system event ran once", systemEvents.length, 1);
    const withSystem = systemEvents[0];
    expectSame("context_with_system event type", withSystem?.type, "context_with_system");
    expectSame("context_with_system messages is an array", Array.isArray(withSystem?.messages), true);
    expectTrue("context_with_system includes the system transcript",
      (withSystem?.messages ?? []).some((message: any) => message?.role === "system"));
  } finally {
    harness.cleanup();
  }
});

test("tool_call carries the call shape and a block reaches the model as the error", async () => {
  const toolEvents: any[] = [];
  let toolCallSignal: AbortSignal | undefined;
  let executed = 0;
  const tool: AgentTool = {
    ...contractTool("probe_tool", "PROBE-TOOL-RESULT"),
    execute: async () => {
      executed++;
      return { content: [{ type: "text", text: "PROBE-TOOL-RESULT" }], details: {} };
    },
  } as any;
  const extension: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event, ctx) => {
      toolEvents.push(event);
      toolCallSignal = ctx?.signal;
      return { block: true, reason: "CONTRACT-TOOL-BLOCK" };
    });
  };

  const harness = await createContractHarness({
    tools: [tool],
    toolNames: ["probe_tool"],
    extension,
    stream: sequenceStream(
      contractReply("", {
        toolCalls: [{ id: "contract-tool-call", name: "probe_tool", arguments: { query: "contract" } }],
      }),
      contractReply("after the blocked tool"),
    ),
  });
  try {
    await harness.session.prompt("call the probe tool", { expandPromptTemplates: false });

    expectSame("the tool_call event ran once", toolEvents.length, 1);
    expectSame("tool_call shape", {
      type: toolEvents[0]?.type,
      toolName: toolEvents[0]?.toolName,
      toolCallId: toolEvents[0]?.toolCallId,
      input: toolEvents[0]?.input,
    }, {
      type: "tool_call",
      toolName: "probe_tool",
      toolCallId: "contract-tool-call",
      input: { query: "contract" },
    });
    expectSame("a blocked tool never executed", executed, 0);
    expectTrue("tool_call hands the handler an abort signal", toolCallSignal instanceof AbortSignal);
    expectSame("the tool_call signal is live, not aborted", toolCallSignal?.aborted, false);
    expectIncludes("the block reason reached the next request as the tool error",
      transcriptText(harness.calls[1]?.context), "CONTRACT-TOOL-BLOCK");
  } finally {
    harness.cleanup();
  }
});

test("message_end carries the finalized role and usage", async () => {
  const ended: any[] = [];
  const extension: ExtensionFactory = (pi) => {
    pi.on("message_end", (event) => {
      ended.push(event);
      return undefined;
    });
  };
  const harness = await createContractHarness({
    extension,
    stream: sequenceStream(contractReply("message end answer")),
  });
  try {
    await harness.session.prompt("read message_end", { expandPromptTemplates: false });

    const assistant = ended.find((event) => event?.message?.role === "assistant");
    const user = ended.find((event) => event?.message?.role === "user");
    expectTrue("an assistant message_end arrived", !!assistant);
    expectTrue("a user message_end arrived", !!user);
    expectSame("message_end event type", assistant?.type, "message_end");
    expectSame("assistant content is an array", Array.isArray(assistant?.message?.content), true);
    expectSame("assistant usage is an object", typeof assistant?.message?.usage, "object");
    expectSame("assistant total tokens is a number", typeof assistant?.message?.usage?.totalTokens, "number");
  } finally {
    harness.cleanup();
  }
});

test("session_before_compact carries the arrays anysearch filters", async () => {
  const compactEvents: any[] = [];
  const extension: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", (event) => {
      compactEvents.push(event);
      return undefined;
    });
  };
  const harness = await createContractHarness({
    extension,
    compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
    stream: sequenceStream(contractReply("compact probe answer")),
  });
  try {
    await harness.session.prompt("first compact probe question", { expandPromptTemplates: false });
    await harness.session.prompt("second compact probe question", { expandPromptTemplates: false });
    await harness.session.compact();

    expectAtLeast("the session_before_compact event ran", compactEvents.length, 1);
    const event = compactEvents[0];
    expectSame("session_before_compact event type", event?.type, "session_before_compact");
    expectSame("preparation is an object", typeof event?.preparation, "object");
    expectSame("messagesToSummarize is an array", Array.isArray(event?.preparation?.messagesToSummarize), true);
    expectSame("turnPrefixMessages is an array", Array.isArray(event?.preparation?.turnPrefixMessages), true);
    expectTrue("there is something to summarize", (event?.preparation?.messagesToSummarize ?? []).length > 0);
    expectTrue("summarized messages carry roles",
      (event?.preparation?.messagesToSummarize ?? []).every((message: any) => typeof message?.role === "string"));
  } finally {
    harness.cleanup();
  }
});

test("real session events map to the output event shapes the CLI reads", async () => {
  const domain = makeDomain({
    sources: { enabled: ["tavily"] },
    prompts: [{ name: "system", content: "CONTRACT-OUTPUT-PROBE" }],
  });
  const model: any = { ...TEST_MODEL_DESCRIPTOR, contextWindow: 200000, maxTokens: 4096 };
  const runtime = makeRuntime({
    domain: { config: domain },
    model: {
      model,
      stream: sequenceStream(
        contractReply("", {
          toolCalls: [{ id: "mapping-search-1", name: "search", arguments: { query: "contract mapping probe" } }],
        }),
        contractReply("mapped answer text"),
      ) as any,
    },
    retrieval: { retriever: contractRetriever() as any },
  });

  const events = await drainEvents(runtime.run("map the real session events"));

  const toolCall = eventOfType(events, "tool_call");
  expectSame("mapped tool_call", { name: toolCall?.name, query: toolCall?.args?.query },
    { name: "search", query: "contract mapping probe" });
  const search = eventOfType(events, "search");
  expectSame("mapped search", search?.query, "contract mapping probe");
  const toolResult = eventOfType(events, "tool_result");
  expectSame("mapped tool_result name", toolResult?.name, "search");
  expectSame("mapped tool_result carries a result", typeof toolResult?.result, "object");
  const searchResult = eventOfType(events, "search_result");
  expectSame("mapped search_result carries an envelope", typeof searchResult?.envelope, "object");
  const text = events.find((event) => event?.type === "text" && String(event?.content ?? "").includes("mapped answer text"));
  expectTrue("mapped text carries the answer (events: " + events.map((event) => event?.type).join(",") + ")", !!text);
  expectTrue("the run reports done", events.some((event) => event?.type === "done"));
});
