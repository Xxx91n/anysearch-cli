// What search-credential resolution concluded, shared by the composition root
// and the engine that reports the generation a fanout actually used.

import type { CredentialFileNotice } from "./credential-file-notice";

/**
 * What search-credential resolution concluded. `undefined` at the consumer means
 * "nobody asked" (see `CompositionResult.credentialSources`), so this type only
 * covers the two cases where a resolution actually ran.
 */
export type CredentialSources =
  /**
   * Resolution completed. The writer labels all three arms, `"none"` when an
   * arm has no key.
   *
   * Design: require all three and label the keyless arm - an omitted field and
   * a missing key used to look the same, and only the writer knows which it is.
   */
  | {
      status: "resolved";
      tavily: CredentialSourceLabel;
      exa: CredentialSourceLabel;
      anysearch: CredentialSourceLabel;
      /**
       * Present only when the user credential file exists but could not be used:
       * the file's classification plus one sentence built from it. Absent means
       * "nobody reported a fault" — a healthy file, no file at all, or a seam
       * that never read one. It describes the generation it travels with: a
       * running host re-resolves before each search, so a repair shows up on the
       * next search instead of needing a restart. Never carries the path or the
       * raw error sentence, which can quote the file (spec S2).
       */
      credentialFileFault?: CredentialFileNotice;
    }
  /** Resolution threw. The arms fell back to their own env; `error` explains why. */
  | { status: "failed"; error: string };

/**
 * Where one search arm's key came from. `"none"` means no key is configured: a
 * missing, empty, or whitespace-only key all read as none, because the resolver
 * and this record both trim. Whether the arm can still search, or was built at
 * all, is providerBuildErrors' business.
 */
export type CredentialSourceLabel = "env" | "user" | "none";
