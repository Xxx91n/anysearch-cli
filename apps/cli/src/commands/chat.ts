// ans chat: interactive retrieval-augmented chat session.
// #258: uses the full PI AgentSession through PiAgentRuntime.
// uses createLlmSession deep module from kernel.
// LLM config resolves through the layered loader (cli > env > project > user >
// default): --llm.provider/--llm.model/--llm.base-url/--llm.api flags,
// ANS_LLM_* env, .ans/config.toml (whitelisted keys), ~/.ans/config.toml. Both
// config files fall back to the pre-#323 location while an upgrade has not
// finished, so the paths named here are the defaults, not the only answer.
// baseUrl shape: chat/responses include the version path (..../v1); messages excludes it (anthropic SDK appends /v1/messages).

import { errorText } from "../error-text.js";
import { PROGRAM_REQUEST_TIMEOUT_MS, captureHostEnv, createHostEngine, createLlmSession, parseContextWindow, formatSummaryRebuildLine, resolvePiSessionDir, sessionVerdictsForDir, lookupPiSessionRecord, chatAttemptBusyText, isDomainConstraintError, fallbackAgentDomain, runChatTurn, ChatTurnDrainError, ChatTurnForkError, researchLedgerLine, type ChatSessionFault, type ChatTurnResult, type DomainConfigPort, type CompositionResult, type HostEnv, type SessionBudgetFault } from "@anysearch-cli/kernel";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { domainSearchDirs } from "../db";
import { credentialFileWarning, formatLlmConfigGap, isDomainSchemaError, loadDomainByNameIn, needsLlmSetupHint, readUserCredentials, resolveLlmConfig, resolveProjectContext, userConfigPath, type CredentialFileContents } from "@anysearch-cli/store";
import { parseChatArgv, selectChatSession, formatChatList } from "./chat-session";
import { currentCliTask } from "../cli-task-context";
import { chooseChatCollision } from "./chat-collision";
import { canAskTerminal, terminalAskHuman } from "./ask-human";
import { writeStderrDiagnostic } from "@anysearch-cli/retriever";

/**
 * Design: the two sentences a session fault produces live here, beside their
 * only writer — `chat.ts` is where a CLI user reads them.
 */
function warnCliSessionFault(fault: ChatSessionFault): void {
  writeStderrDiagnostic(
    "[warn] session row registration failed for " + (fault.sessionId ?? "") + ": " +
    fault.message + " — continuing without memory anchors\n",
  );
}

function warnCliBudgetFault(fault: SessionBudgetFault & { sessionId: string }): void {
  writeStderrDiagnostic(
    fault.kind === "init-missing"
      ? "[warn] session store lacks initBudget — continuing unmetered\n"
      : "[warn] budget sync failed for " + fault.sessionId + ": " +
        fault.message + " — continuing unmetered\n"
  );
}

/**
 * What `-p` prints for a finished turn, and whether anything came back at all.
 * An empty or whitespace-only answer counts as nothing: the caller asked for an
 * answer, so printing nothing would read as a silent success.
 */
export function scriptedPrintAnswer(
  result: Pick<ChatTurnResult, "answer" | "sources" | "researchLedger">,
): { text: string; missing: boolean } {
  if (!result.answer?.trim()) return { text: "", missing: true };
  const tail = result.sources?.length ? "\n\n来源\n- " + result.sources.join("\n- ") : "";
  const ledger = result.researchLedger ? "\n\n" + researchLedgerLine(result.researchLedger) : "";
  return { text: result.answer.trimEnd() + tail + ledger + "\n", missing: false };
}

/** Why a wired turn could not be sent: resume refused, or the record unsavable. */
export function sessionUnavailableSentence(reason: ChatTurnResult["sessionUnavailable"]): string {
  return reason === "resume"
    ? "会话恢复失败，本次没有发送问题。\n"
    : "无法保存这段会话，本次没有发送问题。\n";
}

/**
 * 给 `ans chat` 建检索引擎：主路径和两条兜底共用同一份 8 秒预算。
 * The credential file is parsed once at command start; an edit takes effect
 * on the next `ans chat`.
 */
export function createChatEngine(
  mode: "persistent" | "memory",
  domain: string | undefined,
  opts: { host: HostEnv; domainDeclared?: boolean; credentialsFile?: CredentialFileContents },
): CompositionResult {
  return createHostEngine({
    host: opts.host,
    db: mode === "persistent" ? "durable" : "memory",
    // Design: both modes use the CLI's domains chain — a source checkout reads
    // the committed repo-root TOMLs, an installed CLI its package copy. The old
    // memory fallback used the bare kernel chain and drifted from the
    // persistent path; one chain keeps the fallback on the same domains.
    domainsDirs: domainSearchDirs(opts.host.env, opts.host.cwd),
    credentialsFile: opts.credentialsFile,
    domain,
    ...(opts.domainDeclared !== undefined ? { domainDeclared: opts.domainDeclared } : {}),
    requestTimeoutMs: PROGRAM_REQUEST_TIMEOUT_MS,
  });
}

export async function runChat(argv: string[]): Promise<number> {
  let flags, options;
  try { ({ flags, options } = parseChatArgv(argv)); }
  catch (error) { writeStderrDiagnostic(errorText(error) + "\n"); return 2; }
  const query = options.retryInterrupted ? undefined : options.query;
  if (!options.retryInterrupted && !options.list && !(options.print ? query?.trim() : query)) {
    writeStderrDiagnostic('用法：ans chat [-p] [--continue | --session ID] "问题"\n接着问被打断的那轮：ans chat -c [--session ID]\n查看会话：ans chat --list [--unassigned]\n');
    return 2;
  }
  const printOnly = options.print || options.retryInterrupted;
  // Progress lines are diagnostics in -p mode: they must survive a closed
  // stderr exactly like the rest of the file's warnings. Interactive output
  // stays on stdout.
  const logProgress: (line: string) => void = printOnly
    ? (line) => writeStderrDiagnostic(line + "\n")
    : (line) => console.log(line);
  // One frozen environment for the whole chat run; env/home/cwd reads below come from it.
  const host = captureHostEnv();
  const project = resolveProjectContext(host.cwd, host.env);

  // Design: the main path uses the durable store; only a failed open falls
  // back to ":memory:" (and says so).
  // Design: a name the operator declared (env or the persisted selection) that
  // cannot be resolved stops the command; the product's own "default"
  // convention may fall back. `active.declared` carries that distinction into
  // the engine, so this path does not re-decide it.
  const active = resolveActiveDomain(host.env);
  const domainName = active.name;

  // Design: parse the user credential file once here, hand the result to
  // both consumers, and report its fault here — so a broken file is said once.
  // The model resolver also gets `host.home`, since its endpoint-mismatch
  // warning names that path.
  const credentialFile = readUserCredentials({ home: host.home });
  const credentialFault = credentialFileWarning(credentialFile);
  if (credentialFault) writeStderrDiagnostic("[config] " + credentialFault + "\n");

  let engine: CompositionResult;
  let domain: DomainConfigPort;
  // sessions.domain is metadata only; record the domain actually in use so a
  // fallback run does not claim a domain that failed to load. All three engine
  // fallbacks below see the same `host` snapshot.
  let sessionDomain = domainName;
  // False only when the durable DB could not be opened at all; an in-memory
  // store must not be registered as a resumable session.
  let durableStore = true;
  try {
    engine = createChatEngine("persistent", domainName, {
      host,
      domainDeclared: active.declared,
      credentialsFile: credentialFile,
    });
    domain = engine.config || loadDomainByNameIn(domainName, engine.domainsDirs) as DomainConfigPort;
  } catch (e) {
    // A configured-but-broken domain is a configuration error, not an
    // availability problem: fail closed instead of silently dropping the
    // operator's domain (allowlist / weights / compaction) to the default.
    // Same predicate as createEngine; the CLI top-level handler prints the
    // error and exits non-zero (#162). Missing domains and DB/IO faults keep
    // the fallback below.
    if (isDomainSchemaError(e) || isDomainConstraintError(e)) throw e;
    if (printOnly) {
      writeStderrDiagnostic("读取领域或打开持久库失败。 " + errorText(e) + "\n");
      return 1;
    }
    writeStderrDiagnostic("[warn] Domain load failed: " + errorText(e) + ", using fallback.\n");
    // Fallback: tools are still filtered (search, plus the fetch placeholder);
    // the engine is built without a domain, so every search source stays
    // available and no budget cap applies. Still on the durable DB so memory
    // reads keep working.
    // Design: if the durable DB itself is unavailable, degrade to the in-memory
    // engine rather than failing the run — `ans chat` must still answer, it just
    // loses persistence (and the memory wiring is then skipped, since an
    // in-memory store cannot be resumed). Losing chat entirely is the worse
    // trade; the warning says exactly what was lost.
    let persistentOk = true;
    try {
      engine = createChatEngine("persistent", undefined, {
        host,
        credentialsFile: credentialFile,
      });
    } catch (e2) {
      persistentOk = false;
      writeStderrDiagnostic("[warn] Durable database unavailable (" + errorText(e2) +
        "); continuing with an in-memory store — memory will NOT persist across runs.\n");
      // Design: 这条兜底也把解析好的 key 递给引擎 — exa 的工厂只按传进来的值分岔
      // （#500），不带 seam 的引擎会让有 key 的机器拿到免费额度臂。凭据文件还是上面
      // 那一份解析结果，不再读第二次。
      engine = createChatEngine("memory", undefined, {
        host,
        credentialsFile: credentialFile,
      });
    }
    durableStore = persistentOk;
    sessionDomain = "default";
    domain = fallbackAgentDomain();
  }
  const { store } = engine;

  let requestedSessionId: string | undefined;
  try {
    // PI owns full transcripts. A store row alone may only be a search or a
    // memory anchor, and is not proof that a conversation can be resumed.
    // The reader scans the record directory once and maps store ids to PI
    // handles in one place, so the list and a resume judge the same file.
    // Neither branch creates it twice: a brand-new chat needs no scan.
    if (options.list) {
      if (!durableStore) throw new Error("无法读取持久会话列表。");
      if (!options.unassigned && !project.root) throw new Error("无法确定当前项目。用 --list --unassigned 查看未归属会话。");
      const root = options.unassigned ? null : project.root;
      console.log(root ? "项目：" + root : "未归属会话（没有可靠的项目记录）");
      // A damaged row is still listed, with what is wrong with it: the user may
      // want to inspect or repair that file by hand.
      const readRecord = sessionVerdictsForDir(resolvePiSessionDir(host.env));
      for (const line of formatChatList(readRecord, store.listChatSessions(root))) {
        console.log(line);
      }
      return 0;
    }
    // Design: reader 只在真正续聊时才被调用；普通提问不碰记录目录。
    requestedSessionId = selectChatSession(store, options, project.root,
      printOnly ? undefined : (id) => lookupPiSessionRecord(resolvePiSessionDir(host.env), id).verdict);
    if (!durableStore && requestedSessionId) throw new Error("持久库不可用，无法恢复会话。");
  } catch (error) { writeStderrDiagnostic(errorText(error) + "\n"); return 1; }

  // Resolve LLM config: CLI flag > env > project > user > default.
  const cfg = resolveLlmConfig({ home: host.home, env: host.env, cwd: host.cwd, flags, credentialsFile: credentialFile });
  if (!cfg.provider || !cfg.model) {
    // #581: say what the files actually are, in one fixed order: broken file(s),
    // then the half-written one (file, env, or CLI layer), then the stored key
    // nobody can use. The shared hint decides the "nothing configured" line:
    // half config names the missing field instead, except an empty [llm] (no
    // fields at all), which gets both; a broken user file never gets the hint.
    const gap = formatLlmConfigGap(cfg);
    if (gap) writeStderrDiagnostic(gap + "\n");
    if (needsLlmSetupHint(cfg)) {
      writeStderrDiagnostic("LLM provider not configured.\n");
      writeStderrDiagnostic("Set with: ans llm set anthropic claude-sonnet-4-6  (writes " + userConfigPath(host.home) + ")\n");
      writeStderrDiagnostic("Or:       export ANS_LLM_PROVIDER=anthropic ANS_LLM_MODEL=claude-sonnet-4-6\n");
    }
    return 3;
  }

  // Initialize LLM session via kernel deep module.
  let session;
  try {
    // custom endpoint config — api is required when baseUrl is set (explicit
    // three-way; no protocol sniffing; loader already warned on a bare baseUrl,
    // createLlmSession is the fail-closed backstop). cfg.apiKey supplies the
    // secret via env_key indirection or ANS_LLM_API_KEY.
    session = await createLlmSession({
      provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, api: cfg.api, apiKey: cfg.apiKey,
      // #113: custom endpoints have no catalog window; the wiring
      // reads the env here (kernel stays env-free). Unknown window -> 128000.
      contextWindow: parseContextWindow(host.env.ANS_LLM_CONTEXT_WINDOW),
    });
  } catch (e) {
    writeStderrDiagnostic("Failed to initialize LLM: " + errorText(e) + "\n");
    return 3;
  }

  // Design: the session-registration decision tree lives in the kernel (#769);
  // this host keeps only the sentence a CLI user reads when it faults.
  const previousSession = requestedSessionId ? store.getChatSession?.(requestedSessionId) : undefined;
  // The attempt's project. A resumed conversation keeps the project it already
  // belongs to; a new one takes the directory it started in.
  const attemptProject = previousSession ? previousSession.projectRoot : project.root ?? null;

  // Ctrl-C reaches the run as this abort. The listener is attached when the
  // attempt really starts, so a signal during the lease wait keeps its old
  // meaning (the process default) instead of being swallowed.
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  const listenForInterrupt = () => {
    process.off("SIGINT", interrupt);
    process.on("SIGINT", interrupt);
  };

  const cliTask = currentCliTask();
  // `-p` is scripted: it never waits on another process and never prompts.
  const human = printOnly ? undefined : terminalAskHuman(host.env);

  let result: ChatTurnResult;
  try {
    result = await runChatTurn({
      host,
      request: {
        query,
        ...(requestedSessionId !== undefined ? { sessionId: requestedSessionId } : {}),
        mustResume: !!requestedSessionId,
        scripted: printOnly,
        attemptProject,
        attemptCompletion: "strict",
        drainFailure: "throw",
      },
      engine: { engine, domain, sessionDomain, durableStore },
      llm: session,
      task: {
        ...(cliTask?.taskId !== undefined ? { taskId: cliTask.taskId } : {}),
        // Every corner where an UNDECLARED domain cannot be metered prints here, so
        // a degraded run never looks like a healthy unmetered one. The `[warn]`
        // prefix matches the CLI's other warnings; a dead stderr must not abort
        // the command, which is why the write is guarded.
        warn: (m) => {
          writeStderrDiagnostic("[warn] " + m + "\n");
        },
        fallbackText: "this run falls back to the session account",
        // Best-effort context link: which conversation this task ran under. The
        // task bills on its own, but "which session was this" is what diagnostics
        // and upgrade admission (#309) want to read off the task record.
        attachSession: (id) => {
          if (cliTask) { try { cliTask.attachSession(id); } catch { /* best-effort link */ } }
        },
      },
      session: {
        syncBudget: true,
        mint: "uuid",
        onFault: warnCliSessionFault,
        onBudgetFault: warnCliBudgetFault,
      },
      runtime: {
        // The CLI is the only host with a terminal; the adapter says
        // cannot-ask when the TTY disappears mid-run.
        ...(human ? { human } : {}),
      },
    }, {
      signal: cancellation.signal,
      // Design: a scripted run never waits on another process; an interactive one
      // asks a person. No callback means "do not ask" — the kernel then refuses
      // with the busy answer instead of inventing a prompt.
      onBusy: printOnly
        ? undefined
        : (sessionId) => chooseChatCollision(sessionId, canAskTerminal(host.env, process.stdin)),
      progress: (event) => {
        switch (event.kind) {
          case "session":
            logProgress("[session] " + event.sessionId);
            break;
          case "session-fork":
            logProgress("[session] 已 fork，新句柄：" + event.sessionId);
            break;
          case "start":
            listenForInterrupt();
            if (!project.root) writeStderrDiagnostic("[提示] 无法确定当前项目，不能自动选择最近会话。\n");
            if (!printOnly) {
              console.log("ans chat: " + query);
              console.log("---");
            }
            break;
          case "recovery":
            writeStderrDiagnostic(event.notice + "\n");
            break;
          case "text":
            if (!printOnly) process.stdout.write(event.content);
            break;
          case "tool-call":
            logProgress("\n[tool: " + event.name + "] " + JSON.stringify(event.args));
            break;
          case "tool-result":
            logProgress("[result: " + event.name + "]");
            break;
          case "search":
            logProgress("\n[search: " + event.query + "]");
            break;
          case "search-result":
            logProgress("[search done]");
            break;
          case "done":
            if (printOnly) break;
            console.log("\n---");
            console.log(event.summary);
            if (event.recovery) console.log("\n" + event.recovery);
            // Report the run's own accounting; a dimension the provider
            // never reported is named instead of zero-filled into "free".
            if (event.usage) {
              const u = event.usage;
              console.log(
                "[usage] calls=" + u.assistantCalls +
                " in=" + u.inputTokens + " out=" + u.outputTokens +
                " cacheRead=" + u.cacheReadTokens + " cacheWrite=" + u.cacheWriteTokens +
                " total=" + u.totalTokens + " costUsd=" + u.costUsd + "(" + u.costSource + ")" +
                " compaction=" + u.compactionCalls + "/" + u.compactionTokens + "tok/" + u.compactionCostUsd + "usd" +
                (event.context ? " window=" + event.context.window + " ctxTokens=" + (event.context.tokens ?? "unknown") : "") +
                (u.missing.length ? " MISSING=" + u.missing.join(",") : ""),
              );
            }
            break;
          case "error":
            writeStderrDiagnostic("\n[error] " + event.message + "\n");
            break;
        }
      },
    });
  } catch (error) {
    // Design: a lost memory write means the answer must not be printed as if the
    // turn had been recorded. The kernel carries the answer it cost.
    if (error instanceof ChatTurnDrainError) {
      if (error.answer) writeStderrDiagnostic("模型已答完，但收尾出错，本次没有输出答案。\n");
    }
    if (error instanceof ChatTurnForkError) {
      writeStderrDiagnostic("新会话登记失败，本次没有发送问题。\n");
      return 1;
    }
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
  }

  // Contention, not a crash: the wording (and what it says about clearing a
  // dead lease) comes from the kernel, so both hosts print the same sentence.
  if (result.outcome === "session-busy") {
    if (result.error?.busy) writeStderrDiagnostic(chatAttemptBusyText(result.error.busy) + "\n");
    return 1;
  }
  if (result.outcome === "session-unavailable") {
    writeStderrDiagnostic(sessionUnavailableSentence(result.sessionUnavailable));
    return 1;
  }

  // #264 (D9): a suspended summary was either rebuilt from current sources or it
  // was not. The kernel reads this AFTER the drain (a rebuild is background work
  // the drain waits for), so an empty memory block is not read as "there was
  // never a summary".
  for (const r of result.summaryRebuilds) logProgress(formatSummaryRebuildLine(r));
  // Summary calls are a separate, real cost; report them apart from the run.
  // The reuse/compress adjudication is its own book (D4 重判): one judgment call
  // must not read as a summary the summarizer never made.
  const memoryUsage = result.usage.memorySummary;
  if (memoryUsage && memoryUsage.calls > 0) {
    logProgress(
      "[usage] memory-summary calls=" + memoryUsage.calls +
      " in=" + memoryUsage.inputTokens + " out=" + memoryUsage.outputTokens +
      " total=" + memoryUsage.totalTokens + " costUsd=" + memoryUsage.costUsd +
      (memoryUsage.missing.length ? " MISSING=" + memoryUsage.missing.join(",") : ""),
    );
  }
  const adjudicationUsage = memoryUsage?.adjudication;
  if (adjudicationUsage && adjudicationUsage.calls > 0) {
    logProgress(
      "[usage] memory-adjudication calls=" + adjudicationUsage.calls +
      " in=" + adjudicationUsage.inputTokens + " out=" + adjudicationUsage.outputTokens +
      " total=" + adjudicationUsage.totalTokens + " costUsd=" + adjudicationUsage.costUsd +
      (adjudicationUsage.missing.length ? " MISSING=" + adjudicationUsage.missing.join(",") : ""),
    );
  }
  // #302: this execution's own budget, read AFTER the drain so compaction,
  // summary/re-judge and late settlement are already on the row. What the run
  // spent vs the caps the domain declared for THIS task — the conversation's
  // history is a different row in a different table, so the two reports can
  // never blur. A nonzero reserve here is in-flight or fault-left work, not
  // part of the spend: reported, not hidden.
  const taskBalance = result.taskBudget?.balance;
  if (taskBalance) {
    logProgress(
      "[task-budget] this execution: tokens=" + taskBalance.spentTokens + "/" + taskBalance.tokenCap +
      " calls=" + taskBalance.billableCalls + "/" + taskBalance.callCap +
      " usd=" + taskBalance.spentUsd + "/" + taskBalance.usdCap +
      (taskBalance.reservedTokens > 0 ? " reserved=" + taskBalance.reservedTokens + "tok (still in flight or left by a fault)" : ""),
    );
  }
  // S5: this-run and cumulative are reported apart. The conversation's own
  // account is the session row — CLI chats no longer spend it, so what it shows
  // is the history this conversation accumulated before the task form (or
  // through its unmigrated callers). Only printed when the row exists: an
  // undeclared domain has no session row and no account to report.
  const sessionBalance = result.sessionBudget;
  if (sessionBalance) {
    logProgress(
      "[session-budget] conversation history: tokens=" + sessionBalance.spentTokens + "/" + sessionBalance.tokenCap +
      " calls=" + sessionBalance.billableCalls + "/" + sessionBalance.callCap +
      " usd=" + sessionBalance.spentUsd + "/" + sessionBalance.usdCap +
      " — CLI chats no longer spend this account",
    );
  }
  // #1000: the research ledger is printed once. `-p` appends it to stdout
  // through scriptedPrintAnswer; interactive mode writes it to stderr by
  // ticket requirement, keeping stdout for the streamed answer.
  const ledgerLine = result.researchLedger ? researchLedgerLine(result.researchLedger) : undefined;
  const writeLedgerLine = (): void => {
    if (!ledgerLine) return;
    if (printOnly) process.stdout.write(ledgerLine + "\n");
    else writeStderrDiagnostic(ledgerLine + "\n");
  };
  if (!printOnly) writeLedgerLine();
  const finishPrintOnlyWithLedger = (code: number): number => {
    if (printOnly) writeLedgerLine();
    return code;
  };

  // The attempt's own record now says finished only when the run reached its
  // end; a run that errored or was cancelled keeps the unfinished row.
  if (result.aborted) {
    // Only `-p` holds an answer back to print. An interactive stop already
    // showed whatever the model streamed, so there is no lost answer to report.
    if (printOnly && !scriptedPrintAnswer(result).missing) {
      writeStderrDiagnostic("模型已答完，但收尾时被中断，本次没有输出答案。\n");
    }
    return finishPrintOnlyWithLedger(130);
  }
  if (result.outcome === "failed" || result.outcome === "budget-stopped" || result.outcome === "domain-stopped") {
    return finishPrintOnlyWithLedger(1);
  }
  if (!printOnly) return 0;
  const printed = scriptedPrintAnswer(result);
  if (printed.missing) {
    const code = finishPrintOnlyWithLedger(1);
    writeStderrDiagnostic("模型没有返回答案。\n");
    return code;
  }
  process.stdout.write(printed.text);
  return 0;
}
