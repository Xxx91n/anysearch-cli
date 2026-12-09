// #973: the live domain re-read, without a runtime.
//
// These tests import the extracted module directly and drive it with a fake
// reloader, so the four answers it has to tell apart — unchanged, reloaded,
// failed, and the legal absence of an undeclared domain — are each one line of
// setup. The last test is the #188 seam: a reload's epoch has to reach the
// ledger caps, or a TOML cap raise would only land after a restart.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { DomainReloadResult, DomainSchema } from "@anysearch-cli/store";
import type { BudgetLedgerPort } from "../src/ports";
import { DomainProbe } from "../src/domain-reload";
import { RunBudgetCycle } from "../src/run-budget";

class FakeLedger implements BudgetLedgerPort {
  readonly caps: unknown[] = [];
  reserveCalls(): boolean { return true; }
  settleCalls(): void {}
  reserveTokens(): boolean { return true; }
  settleTokens(): void {}
  reserveUsd(): boolean { return true; }
  settleUsd(): void {}
  initBudget(_id: string, caps: unknown): void { this.caps.push(caps); }
}

function probe(answers: DomainReloadResult[], over: {
  legalAbsence?: (failure: { fault: "missing" | "broken" }) => boolean;
} = {}) {
  const applied: DomainSchema[] = [];
  const warnings: string[] = [];
  const state = { warnedAbsent: false };
  const queue = [...answers];
  const instance = new DomainProbe({
    reload: () => queue.shift() ?? { kind: "unchanged" },
    legalAbsence: over.legalAbsence ?? (() => false),
    apply: (schema) => applied.push(schema),
    warn: (message) => warnings.push(message),
    state,
  });
  return { probe: instance, applied, warnings, state };
}

const reloaded = (schema: DomainSchema): DomainReloadResult => ({ kind: "reloaded", schema });

/** A stand-in for a parsed domain: these tests never read its sections. */
const schemaNamed = (name: string): DomainSchema => ({ name } as unknown as DomainSchema);

test("unchanged leaves the config alone and reports no epoch", () => {
  const { probe: domain, applied } = probe([{ kind: "unchanged" }]);

  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: false });
  assert.deepEqual(applied, []);
});

test("a reload swaps the config this run obeys and reports the epoch", () => {
  const next = schemaNamed("new");
  const { probe: domain, applied } = probe([reloaded(next)]);

  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: true });
  assert.deepEqual(applied, [next]);
});

test("a failed read stops the run, and the stop fails the same way twice", () => {
  const failed: DomainReloadResult = { kind: "failed", fault: "broken", reason: "TOML 解析失败" };
  const { probe: domain, applied } = probe([failed, failed]);

  const first = domain.atRunStart();
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.match(first.message, /领域配置读不出来，这次没跑：TOML 解析失败/);
  assert.match(first.message, /ans domain/);
  assert.deepEqual(applied, []);

  const second = domain.atRunStart();
  assert.equal(second.ok, false);
});

test("an undeclared domain whose file is gone continues, and says so once", () => {
  const legal = (failure: { fault: "missing" | "broken" }): boolean => failure.fault === "missing";
  const absent: DomainReloadResult = { kind: "failed", fault: "missing", reason: "没找到 active.toml" };
  const { probe: domain, warnings, state } = probe([absent, absent], { legalAbsence: legal });

  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: false });
  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: false });

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /没指定领域/);
  assert.match(warnings[0], /沿用上次读到的配置继续/);
  assert.equal(state.warnedAbsent, true);
});

test("a broken file is never a legal absence, even for an undeclared domain", () => {
  const legal = (failure: { fault: "missing" | "broken" }): boolean => failure.fault === "missing";
  const { probe: domain } = probe(
    [{ kind: "failed", fault: "broken", reason: "权限不够" }],
    { legalAbsence: legal },
  );

  assert.equal(domain.atRunStart().ok, false);
});

test("a mid-run reload leaves an epoch the next run boundary picks up", () => {
  const { probe: domain } = probe([{ kind: "unchanged" }, reloaded(schemaNamed("edited"))]);

  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: false });

  assert.equal(domain.atToolCall(), undefined);
  // The file did not change again, so only the remembered epoch can report it.
  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: true });
  // Reported, not consumed: a run that stops before refreshing keeps it.
  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: true });
  domain.consumeEpoch();
  assert.deepEqual(domain.atRunStart(), { ok: true, epochChanged: false });
});

test("a tool call against an unreadable config is blocked and terminates the run", () => {
  const { probe: domain } = probe([{ kind: "failed", fault: "broken", reason: "TOML 解析失败" }]);

  assert.deepEqual(domain.atToolCall(), {
    block: true,
    reason: "领域配置读不出来，先停手：TOML 解析失败。改回能读的 TOML 再试，或者用 ans domain 换一个领域。",
    terminate: true,
  });
});

test("the epoch a reload reports reaches the ledger caps", () => {
  const { probe: domain } = probe([reloaded(schemaNamed("edited"))]);
  const ledger = new FakeLedger();
  const budget = new RunBudgetCycle({
    scope: { taskId: "task-1", ledger },
    form: "task",
    questionWritten: () => true,
  });

  const runStart = domain.atRunStart();
  assert.equal(runStart.ok && runStart.epochChanged, true);
  if (runStart.ok && runStart.epochChanged) {
    budget.applyCaps({ tokenCap: 4200 });
    domain.consumeEpoch();
  }

  assert.equal(ledger.caps.length, 1);
  assert.equal((ledger.caps[0] as { tokenCap?: number }).tokenCap, 4200);
});
