// PI contract group, boundary 6 of 6 (#910; decision #899).
//
// Locks the tool-definition boundary:
//   - anysearch's real `AgentTool` carries the fields PI requires
//     (`name`, `label`, `description`, `parameters`, `execute`);
//   - the real AgentSession registers it under that name and declares it to the
//     model;
//   - PI validates and executes it, then feeds the tool result back into the
//     next request.
//
// Tool allowlisting, URL trust, saturation and result content stay in the
// business behaviour tests (C1-C8 etc.); this file only locks the shape PI
// accepts and the fields it carries back.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import { SearchSaturation, createSearchTool } from "../src/pi-runtime";
import {
  createContractHarness,
  contractReply,
  contractRetriever,
  declaredToolNames,
  expectSame,
  expectTrue,
  sequenceStream,
} from "./helpers/pi-contract";

function toolResults(context: any): any[] {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  return messages.filter((message: any) => message?.role === "toolResult");
}

test("the real search AgentTool satisfies PI's ToolDefinition boundary", async () => {
  let searched = 0;
  const retriever = contractRetriever();
  const originalSearch = retriever.search.bind(retriever);
  retriever.search = (query: any) => {
    searched++;
    return originalSearch(query);
  };
  const tool = createSearchTool(retriever as any, undefined, undefined, undefined, false, new SearchSaturation());
  const harness = await createContractHarness({
    tools: [tool],
    toolNames: ["search"],
    stream: sequenceStream(
      contractReply("", {
        toolCalls: [{ id: "tool-boundary-1", name: "search", arguments: { query: "tool boundary probe" } }],
      }),
      contractReply("tool boundary answer"),
    ),
  });

  try {
    const definition = harness.session.getToolDefinition("search");
    expectTrue("PI registered the tool", !!definition);
    expectSame("tool name", definition?.name, "search");
    expectSame("tool label", definition?.label, "Search");
    expectSame("tool description is a string", typeof definition?.description, "string");
    const parameters: any = definition?.parameters;
    expectSame("tool parameters are a schema object", typeof parameters, "object");
    expectSame("tool parameters describe an object", parameters?.type, "object");
    expectTrue("tool parameters declare the query", !!parameters?.properties?.query);
    expectSame("tool execute is a function", typeof definition?.execute, "function");

    await harness.session.prompt("call the search tool", { expandPromptTemplates: false });

    expectSame("the model was offered the tool",
      declaredToolNames(harness.calls[0]?.context), ["search"]);
    expectSame("the tool executed once", searched, 1);
    const results = toolResults(harness.calls[1]?.context);
    expectSame("the next request carries one tool result", results.length, 1);
    expectSame("the tool result keeps the call id", results[0]?.toolCallId, "tool-boundary-1");
    expectSame("the tool result carries content", Array.isArray(results[0]?.content), true);
  } finally {
    harness.cleanup();
  }
});
