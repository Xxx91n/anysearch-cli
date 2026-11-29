// What ROOT_READERS in scripts/preflight-plan.mjs should answer. A reader change
// edits two places: that table and this file — the tests read the answers from
// here instead of pinning their own copies. Lists are sorted on export because
// the plan prints readers sorted and the tests compare against that output.
const ANSWERS = {
  domains: ["@anysearch-cli/cli", "@anysearch-cli/kernel", "@anysearch-cli/store"],
  "AGENTS.md": ["@anysearch-cli/store"],
  "eval-badcases.json": ["@anysearch-cli/kernel", "@anysearch-cli/store"],
  "eval-golden.json": ["@anysearch-cli/kernel", "@anysearch-cli/store"],
  "eval-looks.coverage.json": ["@anysearch-cli/store"],
  "eval-looks.json": ["@anysearch-cli/store"],
};

export const EXPECTED_ROOT_READERS = Object.fromEntries(
  Object.entries(ANSWERS).map(([path, readers]) => [path, [...readers].sort()]),
);
