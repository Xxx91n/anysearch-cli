import type { EnvelopeCredentialSources, FusedEnvelope } from "@anysearch-cli/retriever";

/** The credential generation a live host holds and a stored envelope may omit. */
export interface EnvelopeGenerationFallbacks {
  /** The startup credential generation. */
  credentialSources?: EnvelopeCredentialSources | null;
  providerBuildErrors?: Record<string, string>;
}

/**
 * The credential generation one fanout used, read from its envelope. A custom
 * RetrieverPort may omit either field; then fall back to the caller's record.
 * The key is always present (never `undefined`); it is `null` when neither the
 * envelope nor the fallback has a credential record.
 */
export function envelopeGeneration(
  envelope: FusedEnvelope,
  fallbacks: EnvelopeGenerationFallbacks = {},
): { credentialSources: EnvelopeCredentialSources | null; providerBuildErrors: Record<string, string> } {
  return {
    credentialSources: envelope.metadata?.credentialSources === undefined
      ? fallbacks.credentialSources ?? null
      : envelope.metadata.credentialSources,
    providerBuildErrors: envelope.metadata?.providerBuildErrors === undefined
      ? fallbacks.providerBuildErrors ?? {}
      : envelope.metadata.providerBuildErrors,
  };
}
