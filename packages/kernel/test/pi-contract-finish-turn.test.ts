// PI contract group, boundary 2 of 6 (#910; decisions #899 and #901).
//
// Locks the ONE post-construction hook anysearch will keep: after
// `createAgentSession` returns, the AgentSession has already installed its own
// `finishTurn`; assigning another wrapper must still be called by PI's turn
// loop, and returning `{ action: "end" }` must stop the next request. An error
// thrown by the wrapper must surface as a failed turn, not be swallowed.
//
// #901 decided the old three-hook surface shrinks to one: `prepareRequest`
// moves into the official `context` event and `prepareNextTurnWithContext` is
// deleted. That collapse lands in #913; this file locks the seam it will rely
// on: the context event changes only the request (PI's projection), never the
// session record.
//
// The four end-to-end hook behaviours (补搜 re-request, consolidate, cancel
// short-circuit, turn_end not swallowed) also land with #913; this file only
// locks the PI shape they rely on.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  createContractHarness,
  contractReply,
  contractTool,
  expectIncludes,
  expectSame,
  expectTrue,
  messageText,
  sequenceStream,
  transcriptText,
} from "./helpers/pi-contract";

const probeTool = contractTool("probe_tool", "ORIGINAL-TOOL-RESULT");

test("a finishTurn installed after createAgentSession is still called", async () => {
  const harness = await createContractHarness({
    stream: sequenceStream(contractReply("one turn answer")),
  });
  try {
    const original = harness.session.agent.finishTurn;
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
  const harness = await createContractHarness({
    tools: [probeTool],
    toolNames: ["probe_tool"],
    stream: sequenceStream(
      contractReply("", {
        toolCalls: [{ id: "contract-call-1", name: "probe_tool", arguments: { query: "probe" } }],
      }),
      contractReply("a second request must never happen"),
    ),
  });
  try {
    let wrapped = 0;
    (harness.session.agent as any).finishTurn = async () => {
      wrapped++;
      return { action: "end" as const };
    };

    await harness.session.prompt("stop after the tool batch", { expandPromptTemplates: false });

    expectSame("the wrapper ran once", wrapped, 1);
    expectSame("PI stopped before another provider request", harness.calls.length, 1);
  } finally {
    harness.cleanup();
  }
});

test("an error thrown by the finishTurn wrapper becomes a failed turn", async () => {
  const harness = await createContractHarness({
    stream: sequenceStream(contractReply("answer")),
  });
  try {
    (harness.session.agent as any).finishTurn = async () => {
      throw new Error("CONTRACT-FINISH-TURN-THROW");
    };

    await harness.session.prompt("throw from finishTurn", { expandPromptTemplates: false });

    const last = harness.session.agent.state.messages.at(-1) as any;
    expectSame("the turn is recorded as an error", last?.stopReason, "error");
    expectIncludes("the error text is not swallowed", String(last?.errorMessage ?? ""), "CONTRACT-FINISH-TURN-THROW");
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

  const harness = await createContractHarness({
    tools: [probeTool],
    toolNames: ["probe_tool"],
    extension,
    stream: sequenceStream(
      contractReply("", {
        toolCalls: [{ id: "contract-call-2", name: "probe_tool", arguments: { query: "probe" } }],
      }),
      contractReply("final answer"),
    ),
  });
  try {
    await harness.session.prompt("rewrite the tool result for the next request", { expandPromptTemplates: false });

    expectSame("the context event ran once per provider request", contextCalls, 2);
    const secondRequest = transcriptText(harness.calls[1]?.context);
    expectIncludes("the rewritten tool result reached the second request", secondRequest, "REWRITTEN-FOR-THE-REQUEST");
    expectTrue("the original tool result did not reach the second request",
      !secondRequest.includes("ORIGINAL-TOOL-RESULT"));

    const recorded = harness.sessionManager.getBranch()
      .filter((entry: any) => entry?.type === "message" && entry?.message?.role === "toolResult")
      .map((entry: any) => messageText(entry.message));
    expectTrue("the session record kept the original tool result",
      recorded.some((text) => text.includes("ORIGINAL-TOOL-RESULT")));
    expectTrue("the session record did not take the request rewrite",
      recorded.every((text) => !text.includes("REWRITTEN-FOR-THE-REQUEST")));
  } finally {
    harness.cleanup();
  }
});
