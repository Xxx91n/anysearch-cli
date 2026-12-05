// Shared LLM config resolver — now lives in @anysearch-cli/store so CLI and
// MCP use the same rules. This module re-exports it for existing CLI imports
// and tests. The implementation, the project whitelist, the provider/secret
// binding guard, the per-field source report and the source labels all live in
// the store module — there is exactly one copy. The model command text below is
// shared by `ans llm` and `ans doctor`, so the hint cannot drift.

export {
  BASE_URL_SOURCE,
  bindingCommand,
  bindingRetarget,
  displayEndpoint,
  formatLlmConfigGap,
  invalidApiValueLayers,
  KEY_SOURCE_LABELS,
  LLM_API_VALUES,
  llmKeyLabel,
  needsLlmSetupHint,
  normalizeBindingEndpoint,
  parseLlmFlags,
  parseLlmToml,
  PROJECT_LLM_KEYS,
  projectConfigPath,
  providerLabel,
  readUserCredentials,
  REQUIRED_LLM_KEYS,
  resolveConfigHome,
  resolveLlmConfig,
  STORE_KEY_COMMAND,
  storeKeyCommand,
  userConfigPath,
  userCredentialsPath,
  writeUserCredential,
  writeUserLlmConfig,
} from "@anysearch-cli/store";

export type {
  CredentialFileContents,
  LlmConfigFileState,
  LlmConfigFileStatus,
  LlmFileDiagnostic,
  LlmFileDiagnosticKind,
  LlmFileFault,
  LlmLayer,
  LlmValueDiagnostic,
  LlmValueDiagnosticKind,
  ResolvedLlmConfig,
} from "@anysearch-cli/store";

export const MODELS_COMMAND = "ans llm models";

export function modelsCommand(provider: string): string {
  return MODELS_COMMAND + " " + provider;
}
