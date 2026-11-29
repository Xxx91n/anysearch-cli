// The arm lists are the host boundary for the envelope contract: a list that is
// absent, or that holds something other than a provider id, is refused by name.
// Without the element check a host writing `providersCancelled: [null]` clears
// `partial`, the CLI prints "Providers cancelled: null" and `--json` carries a
// null id — a silent success built on a malformed envelope.
import assert from "node:assert/strict";
import test from "node:test";
import { envelopeArmLists } from "../src/envelope-arms";

const full = { providersQueried: ["tavily"], providersCancelled: ["exa"], providersFailed: ["brave"] };

test("the three lists come back under their short names", () => {
  assert.deepEqual(envelopeArmLists(full), { queried: ["tavily"], cancelled: ["exa"], failed: ["brave"] });
});

test("a missing list is named on its own", () => {
  for (const field of ["providersQueried", "providersCancelled", "providersFailed"]) {
    const partial: Record<string, unknown> = { ...full };
    delete partial[field];
    assert.throws(
      () => envelopeArmLists(partial),
      new RegExp("retriever envelope metadata missing " + field + "$"),
      field + " must be the only field named",
    );
  }
  assert.throws(() => envelopeArmLists({ ...full, providersQueried: "tavily" }), /malformed: providersQueried must be a string\[\] of provider ids/);
});

test("absent metadata names all three", () => {
  assert.throws(() => envelopeArmLists(undefined), /missing providersQueried, providersCancelled, providersFailed$/);
  assert.throws(() => envelopeArmLists(null), /missing providersQueried, providersCancelled, providersFailed$/);
});

// Writing the field with a null value is not the same as not writing it: the
// host has the key and must be told the value is unusable.
test("a null list is malformed, not missing", () => {
  for (const field of ["providersQueried", "providersCancelled", "providersFailed"]) {
    assert.throws(
      () => envelopeArmLists({ ...full, [field]: null }),
      new RegExp("retriever envelope metadata malformed: " + field + " must be a string\[\] of provider ids"),
      field + " written as null must read as malformed",
    );
  }
});

test("a list holding a non-string or empty id is refused as malformed", () => {
  for (const bad of [[null], [{ id: "exa" }], [""], [7]]) {
    assert.throws(
      () => envelopeArmLists({ ...full, providersCancelled: bad }),
      /retriever envelope metadata malformed: providersCancelled must be a string\[\] of provider ids/,
      JSON.stringify(bad) + " must be refused",
    );
  }
});

// A sparse array has a length but no ids: `every` skips its holes, so this one
// used to pass and read as three usable arms with `null` in the output.
test("a sparse arm list is refused as malformed", () => {
  assert.throws(
    () => envelopeArmLists({ ...full, providersQueried: new Array(3) }),
    /retriever envelope metadata malformed: providersQueried must be a string\[\] of provider ids/,
  );
});
