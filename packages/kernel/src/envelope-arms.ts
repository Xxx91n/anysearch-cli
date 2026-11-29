// The three arm lists every fanout writes, read by the CLI and both web tools.
// docs/mcp-server.md states the contract for host implementers.
import type { FusedEnvelope } from "@anysearch-cli/retriever";

export interface EnvelopeArmLists {
  queried: string[];
  cancelled: string[];
  failed: string[];
}

// The envelope keys in one place, typed from the contract: a renamed field fails
// to compile here instead of reading every envelope as "missing" at run time.
const ARM_FIELDS = ["providersQueried", "providersCancelled", "providersFailed"] as const;
type ArmField = (typeof ARM_FIELDS)[number];
type ArmMeta = Pick<FusedEnvelope["metadata"], ArmField>;

// Refused as malformed: a list holding anything but provider ids is unusable,
// and naming it "missing" would send the host looking for a field it wrote.
function usableArmList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  // for...of visits a hole as undefined; every() skips holes, which would let
  // `new Array(3)` through as three usable provider ids.
  for (const id of value) if (typeof id !== "string" || id === "") return false;
  return true;
}

// `where` names the caller and round ("research_web round 2"): the three call
// sites throw the same sentence, and a host reading one of them needs to know
// which surface asked before it can find the round that wrote a bad envelope.
export function envelopeArmLists(metadata: unknown, where?: string): EnvelopeArmLists {
  const probe = (metadata ?? {}) as Partial<ArmMeta>;
  const at = where ? " (" + where + ")" : "";
  // Presence, not `=== undefined`: a host that wrote `providersCancelled: null`
  // wrote the field, and calling it missing sends that host looking for a key it
  // already has. A present value that is not a provider-id list is malformed.
  const absent = ARM_FIELDS.filter((field) => !Object.prototype.hasOwnProperty.call(probe, field));
  if (absent.length > 0) throw new Error("retriever envelope metadata missing " + absent.join(", ") + at);
  const malformed = ARM_FIELDS.filter((field) => !usableArmList(probe?.[field]));
  if (malformed.length > 0) {
    throw new Error("retriever envelope metadata malformed: " + malformed.join(", ") + " must be a string[] of provider ids" + at);
  }
  const lists = metadata as ArmMeta;
  return { queried: lists.providersQueried, cancelled: lists.providersCancelled, failed: lists.providersFailed };
}
