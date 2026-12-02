import type { EnvelopeCredentialSources, FusedEnvelope } from "@anysearch-cli/retriever";
import type { CompositionResult } from "./composition";

/**
 * The credential generation one fanout used, read from its envelope. A custom
 * RetrieverPort may omit either field; then fall back to the engine's startup
 * record. The key is always present (never `undefined`); it is `null` when
 * neither the envelope nor the engine has a credential record.
 */
export function envelopeGeneration(
  envelope: FusedEnvelope,
  engine: Pick<CompositionResult, "credentialSources" | "providerBuildErrors">,
): { credentialSources: EnvelopeCredentialSources | null; providerBuildErrors: Record<string, string> } {
  return {
    credentialSources: envelope.metadata?.credentialSources === undefined
      ? engine.credentialSources ?? null
      : envelope.metadata.credentialSources,
    providerBuildErrors: (envelope.metadata?.providerBuildErrors === undefined
      ? engine.providerBuildErrors
      : envelope.metadata.providerBuildErrors) ?? {},
  };
}
