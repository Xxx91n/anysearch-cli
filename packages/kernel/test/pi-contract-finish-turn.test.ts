// PI contract group, boundary 2 of 6 (#910; decisions #899 and #901).
//
// Locks the ONE post-construction hook anysearch keeps: after
// `createAgentSession` returns, the AgentSession has already installed its own
// `finishTurn`; assigning another wrapper must still be called by PI's turn
// loop, and returning `{ action: "end" }` must stop the next request. An error
// thrown by the wrapper must surface as a failed turn, not be swallowed.
//
// #901 replaced the old three-hook surface: `prepareNextTurnWithContext` is
// dead and `prepareRequest` moves into the official `context` event. The last
// case here proves that seam changes only the request (PI's projection), never
// the session record — the property the move depends on.
//
// The four end-to-end hook behaviours (补搜 re-request, consolidate, cancel
// short-circuit, turn_end not swallowed) land with the hook collapse (#913);
// this file only locks the PI shape they will rely on.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  createContractHarness,
  contractReply,
  contractStream,
  expectSame,
  expectTrue,
  transcriptText,
} from "./helpers/pi-contract";

const probeTool: AgentTool = {
  name: "probe_tool",
  label: "Probe",
  description: "PI contract probe tool",
  parameters: Type.Object({ query: Type.String() }),
  execute: async () => ({ content: [{ type: "text", text: "ORIGINAL-TOOL-RESULT" }], details: {} }),
} as any;

function messageText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((block: any) => (typeof block?.text === "string" ? block.text : "")).join("");
  }
  return "";
}

test("a finishTurn installed after createAgentSession is still called", async () => {
  const harness = await createContractHarness({
    stream: () => contractStream(contractReply("one turn answer")),
  });
  try {
    const original = harness.session.agent.finishTurn;
    const descriptor = Object.getOwnPropertyDescriptor(harness.session.agent, "finishTurn");
    expectTrue("PI installed a writable own finishTurn", !!descriptor && descriptor.writable === true);
    expectSame("PI installed a finishTurn before anysearch wraps it", typeof original, "function");

    let wrapped = 0;
    let turnShape: unknown;
    (harness.session.agent as any).finishTurn = async (turn: any, signal?: AbortSignal) => {
      wrapped++;
      turnShape = {
        messageRole: turn?.message?.role,
        toolResultsArray: Array.isArray(turn?.toolResults),
        contextMessagesArray: Array.isArray(turn?.context?.messages),
      };
      return original?.(turn, signal);
    };

    await harness.session.prompt("record exactly one turn", { expandPromptTemplates: false });

    expectSame("the post-construction wrapper ran", wrapped, 1);
    expectSame("the turn context is the shape the wrapper reads", turnShape, {
      messageRole: "assistant",
      toolResultsArray: true,
      contextMessagesArray: true,
    });
  } finally {
    harness.cleanup();
  }
});

test("returning { action: end } from finishTurn stops the next request", async () => {
  let providerCalls = 0;
  const harness = await createContractHarness({
    tools: [probeTool],
    toolNames: ["probe_tool"],
    stream: () => {
      providerCalls++;
      return providerCalls === 1
        ? contractStream(contractReply("", {
          toolCalls: [{ id: "contract-call-1", name: "probe_tool", arguments: { query: "probe" } }],
        }))
        : contractStream(contractReply("a second request must never happen"));
    },
  });
  try {
    let wrapped = 0;
    (harness.session.agent as any).finishTurn = async () => {
      wrapped++;
      return { action: "end" as const };
    };

    await harness.session.prompt("stop after the tool batch", { expandPromptTemplates: false });

    expectSame("the wrapper ran once", wrapped, 1);
    expectSame("PI stopped before another provider request", providerCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test("an error thrown by the finishTurn wrapper becomes a failed turn", async () => {
  const harness = await createContractHarness({
    stream: () => contractStream(contractReply("answer")),
  });
  try {
    (harness.session.agent as any).finishTurn = async () => {
      throw new Error("CONTRACT-FINISH-TURN-THROW");
    };

    await harness.session.prompt("throw from finishTurn", { expandPromptTemplates: false });

    const last = harness.session.agent.state.messages.at(-1) as any;
    expectSame("the turn is recorded as an error", last?.stopReason, "error");
    expectTrue("the error text is not swallowed",
      String(last?.errorMessage ?? "").includes("CONTRACT-FINISH-TURN-THROW"));
  } finally {
    harness.cleanup();
  }
});

test("the official context event rewrites one request, not the session record", async () => {
  let contextCalls = 0;
  const extension: ExtensionFactory = (pi) => {
    pi.on("context", (event) => {
      contextCalls++;
      return {
        messages: event.messages.map((message: any) =>
          message?.role === "toolResult"
            ? { ...message, content: [{ type: "text", text: "REWRITTEN-FOR-THE-REQUEST" }] }
            : message),
      } as any;
    });
  };

  let providerCalls = 0;
  const harness = await createContractHarness({
    tools: [probeTool],
    toolNames: ["probe_tool"],
    extension,
    stream: () => {
      providerCalls++;
      return providerCalls === 1
        ? contractStream(contractReply("", {
          toolCalls: [{ id: "contract-call-2", name: "probe_tool", arguments: { query: "probe" } }],
        }))
        : contractStream(contractReply("final answer"));
    },
  });
  try {
    await harness.session.prompt("rewrite the tool result for the next request", { expandPromptTemplates: false });

    expectTrue("the context event ran before each request", contextCalls >= 2);
    const secondRequest = transcriptText(harness.calls[1]?.context);
    expectTrue("the rewritten tool result reached the second request", secondRequest.includes("REWRITTEN-FOR-THE-REQUEST"));
    expectTrue("the original tool result did not reach the second request", !secondRequest.includes("ORIGINAL-TOOL-RESULT"));

    const recorded = harness.sessionManager.getBranch()
      .filter((entry: any) => entry?.type === "message" && entry?.message?.role === "toolResult")
      .map((entry: any) => messageText(entry.message));
    expectTrue("the session record kept the original tool result", recorded.some((text) => text.includes("ORIGINAL-TOOL-RESULT")));
    expectTrue("the session record did not take the request rewrite", recorded.every((text) => !text.includes("REWRITTEN-FOR-THE-REQUEST")));
  } finally {
    harness.cleanup();
  }
});
