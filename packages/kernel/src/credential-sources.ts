// What search-credential resolution concluded, shared by the composition root
// and the engine that reports the generation a fanout actually used.

import type { CredentialFileNotice } from "./credential-file-notice";

/**
 * What search-credential resolution concluded. `undefined` at a consumer means
 * no seam was configured (see `CompositionResult.credentialSources`); this type
 * covers only a resolution that ran.
 */
export type CredentialSources =
  /**
   * Resolution completed. All three arms are labelled; `"none"` means the arm
   * has no key (missing, empty, and whitespace-only all read as none).
   */
  | {
      status: "resolved";
      tavily: CredentialSourceLabel;
      exa: CredentialSourceLabel;
      anysearch: CredentialSourceLabel;
      /**
       * Present when the user credential file exists but could not be used:
       * the fault classification plus one sentence built from it. Absent means
       * no fault was reported. It never carries the path or the raw error
       * sentence, which can quote the file.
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
