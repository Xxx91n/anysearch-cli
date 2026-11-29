// GitHub Actions provenance, in one place: the eval CLI stamps a ledger row,
// the weekly report names the run it read, and the live executor records the
// round in its artifact. The trace a CI runner can supply is the commit the
// peek ran on (not the later commit that lands the row) and the run that
// produced the verdict; a local run has neither, so each field is left out
// whole instead of written as an empty string. GITHUB_SERVER_URL already
// carries a GitHub Enterprise path prefix, so nothing here adds one.
export function githubRunRef(env: NodeJS.ProcessEnv): { commit?: string; runUrl?: string } {
  const commit = env.GITHUB_SHA?.trim();
  const server = env.GITHUB_SERVER_URL?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  const runId = env.GITHUB_RUN_ID?.trim();
  const runUrl = server && repo && runId ? server + "/" + repo + "/actions/runs/" + runId : undefined;
  return { ...(commit ? { commit } : {}), ...(runUrl ? { runUrl } : {}) };
}
