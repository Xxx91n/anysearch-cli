import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ANS_ATTRIBUTION_DIR_NAME,
  ANS_DB_FILENAME,
  ANS_DIR_NAME,
  ansAttributionRoot,
  ansDbPath,
} from "../src/ans-paths";

// The release scripts cannot import TypeScript, so `scripts/ans-home.mjs` is a
// hand-kept copy of the same rules. A copy nobody checks is a second answer:
// a rename on one side and not the other would have the gate inspect one
// database while the product reads another. This recomputes both sides in one
// sandbox, so drift fails here instead of in production.
interface AnsHomeModule {
  resolveHome(env: NodeJS.ProcessEnv): string;
  ansDbPath(env: NodeJS.ProcessEnv): string;
  ansDataDirPath(name: string, env: NodeJS.ProcessEnv): string;
  ansAttributionRoot(env: NodeJS.ProcessEnv): string;
  NEW_DIR: string;
  DB_FILENAME: string;
  ATTRIBUTION_DIR: string;
}

const modulePath = new URL("../../../scripts/ans-home.mjs", import.meta.url).href;
const ansHome = (await import(modulePath)) as AnsHomeModule;

function sandbox(): { home: string; env: NodeJS.ProcessEnv; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ans-home-parity-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return {
    home,
    env: { USERPROFILE: home, HOME: home },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("the scripts' names are the product's", () => {
  assert.equal(ansHome.NEW_DIR, ANS_DIR_NAME);
  assert.equal(ansHome.DB_FILENAME, ANS_DB_FILENAME);
  assert.equal(ansHome.ATTRIBUTION_DIR, ANS_ATTRIBUTION_DIR_NAME);
});

test("both sides answer the database path the same way", () => {
  const box = sandbox();
  try {
    const expected = join(box.home, ".ans", "ans.db");
    assert.equal(ansHome.ansDbPath(box.env), expected, "fresh install");
    assert.equal(ansDbPath(box.env), expected, "fresh install");

    mkdirSync(join(box.home, ".ans"), { recursive: true });
    writeFileSync(join(box.home, ".ans", "anysearch.db"), "old");
    mkdirSync(join(box.home, ".anysearch"), { recursive: true });
    writeFileSync(join(box.home, ".anysearch", "anysearch.db"), "older");
    assert.equal(ansHome.ansDbPath(box.env), expected, "old database names are ignored");
    assert.equal(ansDbPath(box.env), expected, "old database names are ignored");
  } finally { box.done(); }
});

test("a data-root directory resolves under .ans only", () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, ".anysearch", "attribution-gold-revisions"), { recursive: true });
    mkdirSync(join(box.home, ".anysearch-cli", "attribution-gold-revisions"), { recursive: true });
    assert.equal(
      ansHome.ansDataDirPath("attribution-gold-revisions", box.env),
      join(box.home, ".ans", "attribution-gold-revisions"),
    );
  } finally { box.done(); }
});

test("the attribution root agrees and ignores the old locations", () => {
  const box = sandbox();
  try {
    const expected = join(box.home, ".ans", "attribution-gold-revisions");
    assert.equal(ansHome.ansAttributionRoot(box.env), ansAttributionRoot(box.env));
    assert.equal(ansHome.ansAttributionRoot(box.env), expected);

    mkdirSync(join(box.home, ".anysearch", "attribution-gold-revisions"), { recursive: true });
    mkdirSync(join(box.home, ".anysearch-cli", "attribution-gold-revisions"), { recursive: true });
    assert.equal(ansHome.ansAttributionRoot(box.env), ansAttributionRoot(box.env));
    assert.equal(ansHome.ansAttributionRoot(box.env), expected);
    assert.equal(ansAttributionRoot(box.env), expected);
  } finally { box.done(); }
});
