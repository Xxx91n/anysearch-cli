// ans hitl — HITL review queue for shouldAllowUrl-blocked retrieved-derived URLs.
// headless runs deny-first + enqueue to .ans/hitl.pending (JSONL);
// `ans hitl review` lists the queue; `--allow-url <host>` pre-authorizes a host by writing
// it into the active domain's [sources] urlAllowlist and drops matching pending entries.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ansProjectHitlPath, atomicWriteFileVerified, canonicalVersion, defaultDomainsDirs, domainTomlPath, emitConfigChangeAudit, loadDomainAtPath, loadDomainByNameIn } from "@anysearch-cli/store";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { domainSearchDirs } from "../db";
import { captureHostEnv, resolveDbPath, type HostEnv } from "@anysearch-cli/kernel";
import { hostMatchesEntry, hostnameProblem, normalizeHostname } from "@anysearch-cli/retriever";

interface HitlEntry {
  url: string;
  host: string;
  toolName: string;
  reason: string;
  at: string;
}

function readQueue(queueFile: string): HitlEntry[] {
  if (!existsSync(queueFile)) return [];
  return readFileSync(queueFile, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try { return JSON.parse(l) as HitlEntry; } catch { return null; }
    })
    .filter((e): e is HitlEntry => !!e);
}

// Add host to the active domain TOML [sources].urlAllowlist (append-style, section-replace
// semantics preserved). Returns true on write.
function allowHost(host: string, hostEnv: HostEnv): boolean {
  const domainName = resolveActiveDomain(hostEnv.env).name;
  const dirs = domainSearchDirs(hostEnv.env, hostEnv.cwd);
  const tomlPath = domainTomlPath(hostEnv.cwd, domainName, dirs, hostEnv.env);
  if (!existsSync(tomlPath)) throw new Error("domain TOML not found: " + tomlPath);
  const beforeHosts = loadDomainByNameIn(domainName, dirs).sources.urlAllowlist ?? [];
  // An already-allowed host writes nothing but still clears its queue entries,
  // so it must not trip the writability check below.
  if (beforeHosts.includes(host)) return false;
  // Only the operator's own dirs are writable: a TOML found elsewhere (the
  // packaged domains dir, or a parent project's) is shared by other projects,
  // replaced on upgrade, or read-only in a global install.
  const writableDirs = defaultDomainsDirs(hostEnv.env, hostEnv.cwd);
  if (!writableDirs.map((d) => resolve(d)).includes(resolve(dirname(tomlPath)))) {
    throw new Error(
      "refusing to write " + tomlPath + ": it is outside your own domains dirs ("
      + writableDirs.join(", ") + "). Copy the TOML there, or set ANS_DOMAINS_DIR, and re-run.",
    );
  }
  const src = readFileSync(tomlPath, "utf8");
  const lines = src.split("\n");
  const srcStart = lines.findIndex((l) => l.trim() === "[sources]");
  let next: string[];
  if (srcStart < 0) {
    next = [...lines, "", "[sources]", 'urlAllowlist = ["' + host + '"]', ""];
  } else {
    let srcEnd = lines.length;
    for (let i = srcStart + 1; i < lines.length; i++) {
      if (/^\s*\[.+\]\s*$/.test(lines[i]!)) { srcEnd = i; break; }
    }
    const alIdx = lines.findIndex((l, i) => i >= srcStart && i < srcEnd && /^\s*urlAllowlist\s*=/.test(l));
    if (alIdx >= 0) {
      const m = lines[alIdx]!.match(/^(.*urlAllowlist\s*=\s*\[)([^\]]*)(\].*)$/);
      if (!m) throw new Error("cannot parse urlAllowlist line: " + lines[alIdx]);
      // Rewrite the whole line in canonical spelling: an older CLI's
      // `example.com.` folds into `example.com` instead of becoming a second copy.
      const hosts = [...new Set([
        ...m[2]!.split(",").map((s) => normalizeHostname(s.trim().replace(/^"|"$/g, ""))).filter(Boolean),
        host,
      ])];
      next = [...lines];
      next[alIdx] = m[1] + hosts.map((h) => '"' + h + '"').join(", ") + m[3];
    } else {
      next = [...lines.slice(0, srcStart + 1), 'urlAllowlist = ["' + host + '"]', ...lines.slice(srcStart + 1)];
    }
  }
  // The new TOML has to load while it is still the temp copy, so a bad entry
  // never reaches the real file.
  let after: { allow: string[]; deny: string[] } = { allow: [], deny: [] };
  atomicWriteFileVerified(tomlPath, next.join("\n"), (tmp) => {
    const written = loadDomainAtPath(tmp, dirs);
    after = {
      allow: written.sources.urlAllowlist ?? [],
      deny: written.sources.urlDenylist ?? [],
    };
    // Parsing is not landing: the splice above could have put the host in the
    // wrong section, and that must fail before the rename.
    if (!after.allow.includes(host)) {
      throw new Error("allowlist write did not round-trip for host " + host);
    }
  });
  // D8: ConfigChange audit event into the local trace store (fail-open).
  void emitConfigChangeAudit(resolveDbPath(hostEnv.env), {
    actor: "cli",
    source: "cli",
    path: tomlPath,
    change: { before: beforeHosts, after: after.allow },
    policyVersion: canonicalVersion(after.allow, after.deny),
  });
  return true;
}

export async function runHitl(args: string[]): Promise<number> {
  const hostEnv = captureHostEnv();
  const sub = args[0];
  const allowIdx = args.indexOf("--allow-url");
  const allowHostArg = allowIdx >= 0 ? args[allowIdx + 1] : undefined;

  if (allowIdx >= 0 && !allowHostArg) {
    process.stderr.write("ans hitl: --allow-url requires a host\n");
    return 1;
  }

  if (!sub || sub === "--help" || sub === "-h" || (sub === "review" && !allowHostArg)) {
    if (sub !== "review") {
      process.stdout.write([
        "ans hitl — review queue for blocked retrieved-derived URLs",
        "",
        "Commands:",
        "  review                    List queued URLs awaiting human review",
        "  review --allow-url <host> Allow a host persistently (writes [sources] urlAllowlist) and clear its queue entries",
        "                            <host> is the site on its own: example.com, not https://example.com/ or *.example.com",
        "",
      ].join("\n"));
      return 0;
    }
    const queueFile = ansProjectHitlPath(hostEnv.cwd);
    const entries = readQueue(queueFile);
    if (entries.length === 0) {
      process.stdout.write("hitl queue empty\n");
      return 0;
    }
    for (const e of entries) {
      process.stdout.write(e.at + "  " + e.host + "  " + e.url + "  (" + e.reason + ")\n");
    }
    process.stdout.write(entries.length + " pending; run `ans hitl review --allow-url <host>` to authorize\n");
    return 0;
  }

  if (sub === "review" && allowHostArg) {
    // Same predicate the schema uses, before anything is written: a name the
    // loader would reject stops here, with the reason, and the TOML keeps the
    // bytes it had.
    const problem = hostnameProblem(allowHostArg);
    if (problem) {
      process.stderr.write(
        "ans hitl: " + JSON.stringify(allowHostArg) + " is not a hostname: " + problem
        + ". Write the site on its own, like example.com\n",
      );
      return 1;
    }
    const host = normalizeHostname(allowHostArg);
    const changed = allowHost(host, hostEnv);
    const queueFile = ansProjectHitlPath(hostEnv.cwd);
    const remaining = readQueue(queueFile).filter((e) => !hostMatchesEntry(host, e.host));
    mkdirSync(dirname(queueFile), { recursive: true });
    writeFileSync(queueFile, remaining.map((e) => JSON.stringify(e)).join("\n") + (remaining.length ? "\n" : ""), "utf8");
    process.stdout.write(
      (changed ? "allowed " + host : "already allowed " + host) +
      "; queue now " + remaining.length + " pending\n",
    );
    return 0;
  }

  process.stderr.write("ans hitl: unknown subcommand" + sub + "\n");
  return 1;
}
