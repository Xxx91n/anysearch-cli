// #778 (step 4): clustering is a pure read — rows in, groups out.
// The db read (canonical entity keys) stays with the caller, so this test needs
// no sqlite at all and can pin the two rules that used to hide inside `plan`:
// one object per group (not one URL per group), and a row with no object is
// dropped rather than summarized onto knowledge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterMaterialsByEntity, type EpisodeRow } from "../src/consolidate";

function material(over: Partial<EpisodeRow> & { id: number }): EpisodeRow {
  return {
    entity: "acme",
    title: "Acme",
    snippet: "snippet " + over.id,
    content: null,
    url: "https://ex.com/" + over.id,
    created_at: "2026-01-01 00:00:00",
    last_accessed: null,
    access_count: 0,
    superseded_by: null,
    valid_until: null,
    hasBody: false,
    ...over,
  };
}

test("materials about one object land together even when their entity keys differ", () => {
  const rows = [
    material({ id: 1, entity: "https://cn.example/acme" }),
    material({ id: 2, entity: "https://en.example/acme" }),
    material({ id: 3, entity: "zeta" }),
  ];
  // The canonical pass resolved both Acme pages to one object; zeta has no
  // resolution and keeps its own entity key.
  const groups = clusterMaterialsByEntity(rows, new Map([[1, "acme-co"], [2, "acme-co"]]));
  assert.deepEqual([...groups.keys()].sort(), ["acme-co", "zeta"]);
  assert.deepEqual(groups.get("acme-co")!.map((r) => r.id), [1, 2], "scan order is kept inside a group");
  assert.deepEqual(groups.get("zeta")!.map((r) => r.id), [3]);
});

test("a material with no object is dropped, not guessed into a group", () => {
  const rows = [
    material({ id: 1, entity: null }),
    material({ id: 2, entity: "" }),
    material({ id: 3, entity: "acme" }),
  ];
  const groups = clusterMaterialsByEntity(rows, new Map());
  assert.deepEqual([...groups.keys()], ["acme"]);
  assert.deepEqual(groups.get("acme")!.map((r) => r.id), [3]);
});

test("a canonical key wins over the row's own entity key", () => {
  const rows = [material({ id: 7, entity: "old-key" })];
  const groups = clusterMaterialsByEntity(rows, new Map([[7, "new-key"]]));
  assert.deepEqual([...groups.keys()], ["new-key"]);
});
