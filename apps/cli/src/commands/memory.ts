// ans memory — memory_embeddings maintenance.
// backfill-vectors: idempotent re-embed of rows missing a vector, plus page-body block rebuild/backfill.
// Serves 3 roles: pendingVectors cleanup, pre- upgrade backfill, future model re-embed.

import type { SqliteSessionStore } from "@anysearch-cli/store";
import { captureHostEnv, createEngineForActiveDomain } from "@anysearch-cli/kernel";
import { domainSearchDirs } from "../db";

/** 这条子命令的名字和完整命令只有这一处；doctor 的修复建议也从这里拼。 */
export const BACKFILL_VECTORS_SUBCOMMAND = "backfill-vectors";
export const BACKFILL_COMMAND = "ans memory " + BACKFILL_VECTORS_SUBCOMMAND;

// The store surface these maintenance commands drive, taken from the concrete
// store: method names live here, signatures stay in one place.
type MemoryStore = Pick<
  SqliteSessionStore,
  | "vectorTelemetry"
  | "backfillEmbeddings"
  | "backfillChunkVectors"
  | "scanArchive"
  | "applyArchive"
  | "undoArchive"
>;

function printHelp(): void {
  process.stdout.write(
    [
      "ans memory — memory_embeddings maintenance",
      "",
      "Commands:",
      "  " + BACKFILL_VECTORS_SUBCOMMAND + " [--dry-run] [--limit N]  Embed rows missing a vector and repair page-body blocks (idempotent)",
      "    --dry-run scans the whole store without writing and ignores --limit; --limit caps a real run's pages/blocks.",
      "    Exit 0 on full completion, 1 when a row or block failed to embed, or a page could not be rebuilt.",
      "  forget [--dry-run|--apply] [--limit N] Archive stale, never-accessed episodes",
      "    --dry-run honours --limit and reports that many candidates.",
      "  forget --undo <logId>                   Restore an archived episode (idempotent)",
      "",
    ].join("\n") + "\n"
  );
}

export async function runMemory(args: string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") { printHelp(); return 0; }

  if (sub === BACKFILL_VECTORS_SUBCOMMAND) {
    const dryRun = args.includes("--dry-run");
    const li = args.indexOf("--limit");
    const limit = li >= 0 ? Number(args[li + 1]) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      process.stderr.write(BACKFILL_COMMAND + ": --limit must be a positive integer\n");
      return 2;
    }
    const host = captureHostEnv();
    const eng = createEngineForActiveDomain({
      host,
      domainsDirs: domainSearchDirs(host.env, host.cwd),
    });
    const store: MemoryStore = eng.store;
    const r = await store.backfillEmbeddings(dryRun, dryRun ? undefined : limit);
    const chunks = await store.backfillChunkVectors(dryRun, dryRun ? undefined : limit);
    if (dryRun) {
      process.stdout.write("dry-run: the whole archive has " + r.scanned + " row(s) pending embedding" +
        (r.skipped > 0 ? " (" + r.skipped + " more have an empty title and snippet: nothing to embed)" : "") +
        "; " + chunks.rebuiltPages + " page(s) missing chunks; " + chunks.scanned +
        " block(s) pending embedding (no writes; --limit ignored)\n");
      return 0;
    }
    process.stdout.write("backfilled " + r.embedded + "/" + r.scanned + " vector(s)" +
      (r.failed > 0 ? " (" + r.failed + " failed)" : "") +
      (r.skipped > 0 ? " (" + r.skipped + " skipped: nothing to embed)" : "") + "\n");
    process.stdout.write("chunk index: rebuilt " + chunks.rebuiltPages + " page(s); backfilled " +
      chunks.embedded + "/" + chunks.scanned + " block vector(s)" +
      (chunks.failed > 0 ? " (" + chunks.failed + " failed)" : "") +
      (chunks.rebuildFailed > 0 ? " (" + chunks.rebuildFailed + " page(s) not rebuilt)" : "") + "\n");
    if (chunks.rebuildFailed > 0) {
      process.stderr.write("hint: " + chunks.rebuildFailed + " page(s) could not be rebuilt; retry once, and if it persists check the DB lock and disk space.\n");
    }
    if (r.failed > 0 || chunks.failed > 0) {
      const telemetry = await store.vectorTelemetry();
      process.stderr.write(
        telemetry.absent
          ? "hint: @anysearch-cli/embedding is not installed; install it (npm i -g @anysearch-cli/embedding) and rerun " + BACKFILL_COMMAND + ".\n"
          : "hint: embedding failed — the model downloads on first use; check huggingface.co reachability " +
            "and any proxy/firewall, or pre-seed the cache dir (ANYSEARCH_MODEL_CACHE, default ~/.ans/models) " +
            "from a connected host; run ans doctor to confirm the vector arm is present.\n"
      );
    }
    // Rows with an empty title and snippet have nothing to embed. They are
    // counted apart from failures and leave the exit code alone.
    if (r.skipped > 0) {
      process.stderr.write("note: " + r.skipped + " entr" + (r.skipped === 1 ? "y" : "ies") +
        " had an empty title and snippet (nothing to embed); skipped, not failed, no retry needed.\n");
    }
    if (r.failed > 0 || chunks.failed > 0 || chunks.rebuildFailed > 0) return 1;
    return 0;
  }


  if (sub === "forget") {
    const host = captureHostEnv();
    const eng = createEngineForActiveDomain({
      host,
      domainsDirs: domainSearchDirs(host.env, host.cwd),
    });
    const store: MemoryStore = eng.store;
    const ui = args.indexOf("--undo");
    if (ui >= 0) {
      const logId = Number(args[ui + 1]);
      if (!Number.isInteger(logId) || logId < 1) {
        process.stderr.write("ans memory forget --undo: logId must be a positive integer\n");
        return 2;
      }
      const r = store.undoArchive(logId);
      process.stdout.write(r.ok ? "restored memory" + r.memoryId + " from archive_log" + logId + "\n" : "nothing to undo for archive_log" + logId + "\n");
      return r.ok ? 0 : 1;
    }
    const dryRun = args.includes("--dry-run") || !args.includes("--apply");
    const li = args.indexOf("--limit");
    const limit = li >= 0 ? Number(args[li + 1]) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      process.stderr.write("ans memory forget: --limit must be a positive integer\n");
      return 2;
    }
    const candidates = store.scanArchive({ limit });
    if (candidates.length === 0) { process.stdout.write("no archive candidates\n"); return 0; }
    const r = store.applyArchive(candidates.map((c) => c.id), { dryRun });
    process.stdout.write((dryRun ? "dry-run archive: " : "applied archive: ") + r.archived + " archived, " + r.skipped + " skipped (" + (dryRun ? "no writes" : "undoable: " + r.undoableTotal) + ")\n");
    for (const c of candidates.slice(0, 10)) process.stdout.write("  #" + c.id + " [" + (c.entity ?? "-") + "] " + c.reason + "\n");
    return 0;
  }
  process.stderr.write("ans memory: unknown subcommand '" + sub + "'\n");
  printHelp();
  return 2;
}
