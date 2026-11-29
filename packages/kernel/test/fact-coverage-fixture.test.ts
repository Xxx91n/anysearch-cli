// #614 — the fixed fact set has to stay usable, or the evaluation quietly stops
// measuring anything:
// - three materials or more, because the store's batch gate (CLUSTER_MIN) never
//   sends a smaller cluster to the summarizer;
// - exactly ten facts, the size the ticket asks for;
// - every fact quoted from a page in the set, and every page carrying at least
//   one fact, so "the same materials" is literally true;
// - at least one fact past the snippet window per item, or the two feed methods
//   cannot differ.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import {
  FACT_COVERAGE_ITEMS,
  FACT_COVERAGE_SNIPPET_CHARS,
  factInsideSnippetWindow,
  snippetOf,
} from "../src/eval/fact-coverage/fixtures";

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) passed++;
  else { failed++; console.error("FAIL: " + msg); }
}

const CLUSTER_MIN = 3;
const FACTS_PER_ITEM = 10;

// --- snippet window -------------------------------------------------------
assert(FACT_COVERAGE_SNIPPET_CHARS === 500, "window: the ticket's comparison is against 500 characters");
assert(snippetOf("😀😀😀", 2) === "😀😀", "window: counts code points, not UTF-16 units");
assert(snippetOf("abc", 10) === "abc", "window: a short page comes back whole");
assert(snippetOf("abcdef", 0) === "", "window: a zero window returns nothing");

// --- the set --------------------------------------------------------------
const urls = new Set<string>();
const ids = new Set<string>();

for (const item of FACT_COVERAGE_ITEMS) {
  assert(!ids.has(item.id), "set: duplicate item id " + item.id);
  ids.add(item.id);
  assert(item.topic.trim().length > 0, item.id + ": needs a topic for the report");
  assert(
    item.materials.length >= CLUSTER_MIN,
    item.id + ": needs at least " + CLUSTER_MIN + " materials to form a cluster",
  );
  assert(
    item.facts.length === FACTS_PER_ITEM,
    item.id + ": exactly " + FACTS_PER_ITEM + " facts, got " + item.facts.length,
  );

  for (const material of item.materials) {
    assert(!urls.has(material.url), item.id + ": duplicate url " + material.url);
    urls.add(material.url);
    assert(material.title.trim().length > 0, item.id + ": " + material.url + " needs a title");
    assert(
      snippetOf(material.content).length < material.content.length,
      item.id + ": " + material.url + " must be longer than the snippet window",
    );
  }

  const factsPerMaterial = new Map<string, number>();
  const texts = new Set<string>();
  const quotes = new Set<string>();
  let beyondWindow = 0;
  for (const fact of item.facts) {
    // Two facts resting on the same sentence score twice from one remembered
    // sentence, so the item's denominator is smaller than it says.
    assert(!texts.has(fact.text), item.id + ": two facts have the same text: " + fact.text);
    texts.add(fact.text);
    assert(!quotes.has(fact.quote), item.id + ": two facts share a quote: " + fact.quote);
    quotes.add(fact.quote);
    const material = item.materials.find((m) => m.url === fact.sourceUrl);
    assert(material !== undefined, item.id + ": fact names an unknown page: " + fact.sourceUrl);
    if (!material) continue;
    assert(
      material.content.includes(fact.quote),
      item.id + ": quote is not in " + fact.sourceUrl + ": " + fact.quote,
    );
    factsPerMaterial.set(fact.sourceUrl, (factsPerMaterial.get(fact.sourceUrl) ?? 0) + 1);
    if (!factInsideSnippetWindow(item, fact)) beyondWindow++;
  }
  assert(
    factsPerMaterial.size === item.materials.length,
    item.id + ": every material must carry at least one fact, " + factsPerMaterial.size + "/" + item.materials.length + " do",
  );
  assert(
    beyondWindow > 0,
    item.id + ": at least one fact must sit past the snippet window, or the arms cannot differ",
  );
}

// --- window boundary is per page, not per item ----------------------------
const first = FACT_COVERAGE_ITEMS[0];
if (!first) {
  assert(false, "set: at least one item is required");
} else {
  const deep = first.facts.find((f) => !factInsideSnippetWindow(first, f));
  assert(deep !== undefined, "window: the first item has a fact past the window");
  if (deep) {
    const page = first.materials.find((m) => m.url === deep.sourceUrl)!;
    const atQuote = page.content.indexOf(deep.quote);
    assert(atQuote >= 0, "window: the deep fact's quote exists in its page");
    assert(
      factInsideSnippetWindow(first, deep, atQuote + deep.quote.length),
      "window: a window that reaches the quote counts the fact as inside",
    );
  }
}

console.log("fact-coverage-fixture: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
