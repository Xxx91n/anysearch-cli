// ans llm: configure LLM providers (via @earendil-works/pi-ai).
// List / set / check LLM providers.
// #108: `set` persists to the layered TOML config (~/.ans/config.toml);
// env still overrides the file; secrets stay out of that file.
// #301: the key itself can now live in the user credential file (`ans auth set`),
// which a GUI host without a shell env also reads. Resolution order for the key
// is ANS_LLM_API_KEY > [llm].env_key > the provider's own env var > the credential file.
// `set` drops a stale env_key on provider switch (cross-provider secret guard #120).
// Design: read PI's built-in model catalog instead of maintaining a hand-written
// static table, and require a custom endpoint pair (base_url + api) before
// skipping catalog validation — static lists drift as upstream models change,
// and a custom URL without an explicit API protocol is ambiguous (see
// docs/agents/pi-governance.md, ## Model catalog rules).

import { errorText } from "../error-text.js";
import { findCatalogModel, isProviderName, PROVIDER_FACTORIES, PROVIDER_NAMES, API_KEYS, listCatalogModels, unknownProviderText } from "@anysearch-cli/kernel";
import { modelEnvKeysFor } from "@anysearch-cli/store";
import {
  type CredentialFileContents,
  type LlmConfigFileStatus,
  type ResolvedLlmConfig,
  apiValueProblems,
  BASE_URL_SOURCE,
  displayEndpoint,
  KEY_SOURCE_LABELS,
  LLM_API_VALUES,
  readUserCredentials,
  resolveConfigHome,
  STORE_KEY_COMMAND,
  storeKeyCommand,
  userCredentialsPath as credentialsPath,
  resolveLlmConfig,
  userConfigPath,
  projectConfigPath,
  writeUserLlmConfig,
} from "@anysearch-cli/store";
import { MODELS_COMMAND, modelsCommand } from "./llm-text.js";

/** The six file states, spelled exactly as the listing prints them (#579). */
const LLM_FILE_STATUS_LABELS: Record<LlmConfigFileStatus, string> = {
  missing: "missing",
  empty: "empty",
  "no-llm": "no [llm]",
  half: "half",
  ok: "ok",
  broken: "broken",
};

/** The `Files:` line: both paths, both states, and every key the policy dropped. */
function filesLine(cfg: ResolvedLlmConfig, home: string, cwd: string): string {
  const user = cfg.configFiles.user;
  const project = cfg.configFiles.project;
  let line = "Files: user " + userConfigPath(home) + " [" + LLM_FILE_STATUS_LABELS[user.status] +
    "] | project " + projectConfigPath(cwd) + " [" + LLM_FILE_STATUS_LABELS[project.status] + "]";
  const ignored = (["user", "project"] as const).flatMap((layer) =>
    cfg.configFiles[layer].diagnostics
      .map((d) => d.key)
      .filter((key): key is string => key !== undefined)
      .map((key) => layer + ":" + JSON.stringify(key)));
  if (ignored.length > 0) {
    // Each key carries its file: user keys are unknown names, project keys were
    // refused by the provider/model whitelist, so the fix differs.
    line += " (ignored: " + ignored.join(", ") + ")";
  }
  const notTable = (["user", "project"] as const).filter((layer) =>
    cfg.configFiles[layer].diagnostics.some((d) => d.kind === "llm-not-table"));
  if (notTable.length > 0) {
    // Say which file is not a table so the user edits the right one.
    line += " ([llm] is not a table: " + notTable.join(", ") + ")";
  }
  return line;
}

/** One wording for a provider whose key cannot be known, because the file that
 * would hold it is broken. Both listings say exactly this, and neither repeats the
 * fix: the `Credentials file: BROKEN` line above already ends with it (`file.error`
 * carries it), and a per-provider line would say it once per provider. A record
 * fault is still its own case - the file was read, one entry was not. */
function brokenLabel(file: CredentialFileContents): string {
  return file.fault?.kind === "invalid-record"
    ? "BROKEN (one record cannot be read)"
    : "BROKEN (the credential file could not be read)";
}

/** The BROKEN line both listings below print; the same result also goes to the resolver. */
function printCredentialFault(file: CredentialFileContents): void {
  if (file.error) console.log("Credentials file: BROKEN — " + file.error);
}

/** Which stored entries exist for this provider, as plain words (never a key). */
function storedBindings(file: CredentialFileContents, provider: string): string[] {
  return file.bindings
    .filter((b) => b.provider === provider)
    .map((b) => displayEndpoint(b.endpoint));
}

/** True when any env name this provider's key can live under is set. */
function envKeySet(provider: string): string | undefined {
  return modelEnvKeysFor(provider).find((name) => !!process.env[name]?.trim());
}

/** One refusal for the subcommands that take a provider, so the wording cannot drift. */
function rejectUnknownProvider(provider: string): number {
  process.stderr.write(unknownProviderText(provider) + "\n");
  return 2;
}

export async function runLlm(args: string[]): Promise<number> {
  // ONE root for the whole command, resolved from the process env - the same
  // input `ans auth` resolves it from - and passed explicitly to the resolver and
  // to the credential read, so the listing can never describe another file.
  const env = process.env;
  const home = resolveConfigHome(undefined, env);
  const cwd = process.cwd();
  if (args.length === 0) {
    console.log("ans llm - LLM provider configuration");
    console.log("---");
    // Design: 列表和解析器共用一次读取，下面那行 BROKEN 是这句话唯一的出口。
    const credentialFile = readUserCredentials({ home });
    const cfg = resolveLlmConfig({ home, cwd, credentialsFile: credentialFile });
    const src = (k: keyof typeof cfg.sources) => cfg.sources[k] ?? "unset";
    console.log("Current: " + (cfg.provider || "(not set)") + "/" + (cfg.model || "(not set)") +
      "  [provider:" + src("provider") + " model:" + src("model") + "]");
    // #300: name where EVERY effective value came from, not just provider/model.
    // Sources are layer labels (flag/env/project/user/credentials), never the secret itself.
    console.log("Sources: provider=" + src("provider") + " model=" + src("model") +
      " baseUrl=" + src("baseUrl") + " api=" + src("api") + " apiKey=" + src("apiKey"));
    // #579: both paths come from the same home and cwd the resolver used, so the
    // listing cannot describe a different config root.
    console.log(filesLine(cfg, home, cwd));
    console.log("Credentials: " + credentialsPath(home) + " (plain text; an env value still wins)");
    console.log("");
    console.log("Available providers:");
    printCredentialFault(credentialFile);
    for (const name of PROVIDER_NAMES) {
      const stored = storedBindings(credentialFile, name);
      // Three facts, three outcomes: the provider's own env var is set, its key
      // is the one in effect (possibly from another source), or only a stored
      // binding exists and is not being used. Every env name the provider's key
      // can live under counts, so the listing agrees with the resolver (which
      // accepts GEMINI_API_KEY for google).
      const envName = envKeySet(name);
      const effective = name === cfg.provider && !!cfg.apiKey;
      let label: string;
      if (envName || effective) label = "AUTH";
      else if (stored.length > 0) label = "NO KEY (stored, not in effect)";
      else if (credentialFile.error) label = brokenLabel(credentialFile);
      else label = "NO KEY";
      console.log("  " + name + " [" + label + "]");
      if (envName && !effective) {
        // Name the variable, not a guess: which name carries the key is the
        // usable fact.
        console.log("      env: " + envName);
      }
      if (stored.length > 0 && !effective) {
        // Name the binding, not a guessed cause: the entry may be for another
        // provider or another endpoint.
        console.log("      stored for: " + stored.join(", "));
      }
    }
    console.log("");
    console.log("Commands:");
    console.log("  ans llm set <provider> <model>  Set default LLM provider + model (model required)");
    console.log("  " + STORE_KEY_COMMAND + "         Store the key once (plain text, owner-only)");
    console.log("  ans llm check                   Check auth status for all providers");
    console.log("  " + MODELS_COMMAND + " [provider]       List PI models and context windows");
    // Design: the listing always exits 0 — it reports state, not health; only a
    // usage error exits 2. A broken credential file still prints its BROKEN line.
    return 0;
  }

  const subcommand = args[0];

  if (subcommand === "set") {
    const provider = args[1];
    if (!provider) {
      process.stderr.write("ans llm set <provider> <model>\n");
      process.stderr.write("Providers: " + PROVIDER_NAMES.join(", ") + "\n");
      return 2;
    }
    if (!isProviderName(provider)) return rejectUnknownProvider(provider);
    const model = args[2];
    if (!model) {
      process.stderr.write("ans llm set <provider> <model>\n");
      process.stderr.write("Model is required for " + provider + "; run: " + modelsCommand(provider) + "\n");
      return 2;
    }

    // A paired custom endpoint (baseUrl + api) is its own catalog: any id the
    // operator's server serves is valid, so the PI directory cannot judge it.
    // A bare baseUrl cannot start at all; refuse it here instead of writing a
    // config that fails on the next chat.
    const cfg = resolveLlmConfig({
      home,
      cwd,
      env,
      credentials: false,
      warn: () => {},
    });
    if (cfg.baseUrl && !cfg.api) {
      if (cfg.configFiles.user.status === "broken") {
        const unreadable = cfg.configFiles.user.diagnostics.some(
          (diagnostic) => diagnostic.kind === "unreadable",
        );
        process.stderr.write(unreadable
          ? "The user config file cannot be read; check its permissions or path\n"
          : "The user config file cannot be parsed; fix it first (ans doctor shows the line)\n");
        return 2;
      }
      const problems = apiValueProblems(cfg);
      const invalidApi = problems.length > 0;
      const sourceLayer = cfg.sources.baseUrl;
      let fixLayer = sourceLayer;
      if (problems.some((problem) => problem.layer === "env")) fixLayer = "env";
      else if (problems.some((problem) => problem.layer === "user")) fixLayer = "user";
      const apiValues = LLM_API_VALUES.join(" / ");
      // TOML forbids defining the same key twice: an invalid value must be
      // changed, only a missing one can be added.
      const fileFix = (invalidApi ? "change api = " : "add a line api = ") +
        JSON.stringify(LLM_API_VALUES[0]) + " (or " + LLM_API_VALUES.slice(1).join(" / ") + ")" +
        (sourceLayer === "user" ? " under [llm]" : " in " + BASE_URL_SOURCE.user + " under [llm]");
      const envFix = invalidApi ? "change ANS_LLM_API to " + apiValues : "set ANS_LLM_API=" + apiValues;
      const fix = fixLayer === "user" ? fileFix : envFix;
      // `set` takes no --llm.* flags, so the endpoint can only be env or user.
      const source = sourceLayer === "user" ? BASE_URL_SOURCE.user : BASE_URL_SOURCE.env;
      process.stderr.write("Custom endpoint from " + source + (invalidApi ? " has an invalid api value" : " is missing api") +
        "; " + fix + "\n");
      return 2;
    }
    if (cfg.baseUrl) {
      // An env endpoint is not written to the config; the unchecked id only
      // works while that variable is present. A persisted endpoint is judged
      // by its own catalog and needs no warning.
      if (cfg.sources.baseUrl === "env") {
        process.stderr.write("[WARN] Model \"" + model + "\" was not checked against the PI catalog; " +
          "it is only valid for the custom endpoint from " + BASE_URL_SOURCE.env + ".\n");
      }
    } else {
      try {
        if (!(await findCatalogModel(provider, model))) {
          process.stderr.write("Unknown model for " + provider + ": \"" + model + "\". Run: " + modelsCommand(provider) + "\n");
          return 2;
        }
      } catch (e) {
        // The catalog is local metadata, but a broken install must not block
        // writing the choice; the provider probe below reports the real fault.
        process.stderr.write("[WARN] Could not read the model catalog: " + errorText(e) + "\n");
      }
    }

    console.log("Setting LLM provider: " + provider + "/" + model);
    try {
      const path = writeUserLlmConfig({ provider, model });
      console.log("Written to " + path + " ([llm] section; env vars still override it).");
    } catch (e) {
      process.stderr.write(errorText(e) + "\n");
      return 1;
    }
    console.log("Secrets stay out of the config file — store one once with: " + storeKeyCommand(provider) + ".");
    console.log("An env value (" + (API_KEYS[provider] || "YOUR_API_KEY_ENV") + " / ANS_LLM_API_KEY) still wins over the stored key.");
    console.log("");
    try {
      await PROVIDER_FACTORIES[provider]();
      console.log("[OK] Provider " + provider + " factory loaded successfully.");
    } catch (e) {
      console.log("[WARN] Provider factory failed: " + errorText(e));
      console.log("Make sure the SDK is installed.");
      console.log("If the provider needs a key: " + storeKeyCommand(provider) + "   (or export " + (API_KEYS[provider] || "ITS_API_KEY") + ")");
    }
    return 0;
  }

  if (subcommand === "check") {
    console.log("ans llm check - Auth status");
    console.log("---");
    const credentialFile = readUserCredentials({ home });
    const cfg = resolveLlmConfig({ home, credentialsFile: credentialFile });
    printCredentialFault(credentialFile);
    for (const [name, factoryFn] of Object.entries(PROVIDER_FACTORIES)) {
      const envName = envKeySet(name);
      const fromStore = credentialFile.bindings.some((b) => b.provider === name);
      const effective = name === cfg.provider && !!cfg.apiKey;
      // The resolver's source label IS the answer, so map it instead of
      // collapsing it into "resolved" (which told the user nothing).
      const layer = cfg.sources.apiKey;
      const resolvedFrom = layer ? KEY_SOURCE_LABELS[layer] : "an unknown source";
      let where: string;
      if (envName) where = "KEY SET (" + envName + ")";
      else if (effective) where = "KEY SET (" + resolvedFrom + ")";
      else if (fromStore) where = "KEY SET (stored file, not in effect)";
      else if (credentialFile.error) where = brokenLabel(credentialFile);
      else where = "NO KEY";
      try {
        await factoryFn();
        console.log("  " + name + ": [" + where + "]");
      } catch (e) {
        console.log("  " + name + ": [ERROR] " + errorText(e));
      }
    }
    console.log("");
    console.log("Store a key once: " + STORE_KEY_COMMAND + "   (plain text, owner-only, shared with GUI entries)");
    console.log("Or set an env var: export OPENAI_API_KEY=...");
    return credentialFile.error ? 1 : 0;
  }

  if (subcommand === "models") {
    const provider = args[1];
    if (provider && !isProviderName(provider)) return rejectUnknownProvider(provider);
    try {
      const catalog = await listCatalogModels(provider);
      if (provider) {
        console.log("Models for " + provider + " (id and context window):");
        for (const model of catalog) {
          console.log("  " + model.id + "  " + model.contextWindow + " tokens");
        }
      } else {
        console.log("Available models:");
        for (const name of PROVIDER_NAMES) {
          console.log("  " + name + ":");
          for (const model of catalog.filter((entry) => entry.provider === name)) {
            console.log("    " + model.id + "  " + model.contextWindow + " tokens");
          }
        }
      }
    } catch (e) {
      process.stderr.write(errorText(e) + "\n");
      return 1;
    }
    return 0;
  }

  process.stderr.write("Unknown subcommand: " + subcommand + "\n");
  process.stderr.write("Use: ans llm (list), ans llm set <provider> <model>, ans llm check, " + MODELS_COMMAND + "\n");
  return 2;
}