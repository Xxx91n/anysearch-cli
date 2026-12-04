// Test-run hygiene: the suite must not read the operator's model config.
//
// #864: `research_web` now asks the host's configured model for the next
// question, and it resolves that config live — `ANS_LLM_*` is a config layer a
// developer's shell usually has. Without this scrub, every research test that
// can reach a second round would make a real paid model call, and its round
// count would depend on what the model happened to answer.
//
// HOME/USERPROFILE are already pointed at a throwaway directory by the push
// gate; this covers the layer the gate leaves alone. A test that needs a model
// injects one through `McpToolState` (see research-next-query.test.ts), and a
// test that needs these variables sets them itself.
//
// Loaded by the package's `test` script as `node --import ./test/setup-env.ts`.

for (const key of Object.keys(process.env)) {
  if (key.startsWith("ANS_LLM_")) delete process.env[key];
}
