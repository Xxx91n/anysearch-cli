// GitHub Actions provenance, read by the eval CLI (a ledger row), the weekly
// report (the run it read) and the live executor (its artifact). The commit is
// the one the run executed on, not the later commit that lands the record.
// GITHUB_SERVER_URL already carries a GitHub Enterprise path prefix, so nothing
// here adds one. The release workflow's bash step still assembles its own
// RUN_URL for a step summary — a shell step cannot import this module.
export function githubRunRef(env: NodeJS.ProcessEnv): { commit?: string; runUrl?: string } {
  const commit = env.GITHUB_SHA?.trim();
  const server = env.GITHUB_SERVER_URL?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  const runId = env.GITHUB_RUN_ID?.trim();
  const runUrl = server && repo && runId ? server + "/" + repo + "/actions/runs/" + runId : undefined;
  return { ...(commit ? { commit } : {}), ...(runUrl ? { runUrl } : {}) };
}
