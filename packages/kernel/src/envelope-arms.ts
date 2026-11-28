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

// Refused as missing: an absent list would read as "no arm failed" / "no arm
// cut off", and a list holding anything but provider ids is unusable the same
// way.
function usableArmList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  // for...of visits a hole as undefined; every() skips holes, which would let
  // `new Array(3)` through as three usable provider ids.
  for (const id of value) if (typeof id !== "string" || id === "") return false;
  return true;
}

export function envelopeArmLists(metadata: unknown): EnvelopeArmLists {
  const probe = metadata as Partial<ArmMeta> | undefined;
  const missing = ARM_FIELDS.filter((field) => !usableArmList(probe?.[field]));
  if (missing.length > 0) throw new Error("retriever envelope metadata missing " + missing.join(", "));
  const lists = metadata as ArmMeta;
  return { queried: lists.providersQueried, cancelled: lists.providersCancelled, failed: lists.providersFailed };
}
