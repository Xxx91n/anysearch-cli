// The credential record is defined beside the retriever envelope it travels in.
// Kernel depends on retriever, so aliasing here keeps one shape for producers
// (composition/engine) and consumers (CLI, MCP).
import type { EnvelopeCredentialSourceLabel, EnvelopeCredentialSources } from "@anysearch-cli/retriever";

/** What search-credential resolution concluded; see retriever's Envelope type. */
export type CredentialSources = EnvelopeCredentialSources;

/** Where one arm's key came from; `none` means no key. */
export type CredentialSourceLabel = EnvelopeCredentialSourceLabel;
