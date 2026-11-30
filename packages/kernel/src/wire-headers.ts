// Wire header names for the local HTTP IPC between the dsh host adapter and
// the ans-mcp server.
//
// The dsh adapter drives the MCP tools over HTTP, where there is no
// per-connection workspace. It names its project out of band in this request
// header instead of stuffing it into the model's `projectPaths` argument (the
// two used to share one field, so the host's own patch and the model's
// cross-project choice got confused). The MCP HTTP entry reads the same name
// back. Keeping the literal here means the two ends cannot drift.
export const ANS_PROJECT_HEADER = "x-ans-project";
