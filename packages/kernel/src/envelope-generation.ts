import type { EnvelopeCredentialSources, FusedEnvelope } from "@anysearch-cli/retriever";
import type { CompositionResult } from "./composition";

/**
 * The credential generation one fanout used, read from its envelope. A custom
 * RetrieverPort may omit both fields; then fall back to the engine's startup
 * record. Always returns a present `credentialSources` so callers cannot lose
 * the key by omission.
 */
export function envelopeGeneration(
  envelope: FusedEnvelope,
  engine: Pick<CompositionResult, "credentialSources" | "providerBuildErrors">,
): { credentialSources: EnvelopeCredentialSources | null; providerBuildErrors: Record<string, string> } {
  return {
    credentialSources: envelope.metadata?.credentialSources === undefined
      ? engine.credentialSources ?? null
      : envelope.metadata.credentialSources,
    providerBuildErrors: envelope.metadata?.providerBuildErrors ?? engine.providerBuildErrors ?? {},
  };
}
