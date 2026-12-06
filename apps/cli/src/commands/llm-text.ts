export const MODELS_COMMAND = "ans llm models";

/** The model discovery command for one provider, shared by `ans llm` and `ans doctor`. */
export function modelsCommand(provider: string): string {
  return MODELS_COMMAND + " " + provider;
}
