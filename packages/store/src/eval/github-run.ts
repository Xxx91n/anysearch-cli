// GitHub Actions provenance. The eval CLI and the weekly report both need to
// say which run wrote a record; one implementation keeps them agreeing on what
// "this run" means (and on trimming a variable GitHub leaves padded).
export function githubRunRef(env: NodeJS.ProcessEnv): { commit?: string; runUrl?: string } {
  const commit = env.GITHUB_SHA?.trim();
  const server = env.GITHUB_SERVER_URL?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  const runId = env.GITHUB_RUN_ID?.trim();
  const runUrl = server && repo && runId ? server + "/" + repo + "/actions/runs/" + runId : undefined;
  return { ...(commit ? { commit } : {}), ...(runUrl ? { runUrl } : {}) };
}
