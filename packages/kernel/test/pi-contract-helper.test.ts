// Self-test for the PI contract helpers: the assertion wrappers are what every
// contract test reports through, so their failure text is part of the contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { expectMatch } from "./helpers/pi-contract";

test("expectMatch names the field and actual type when the value is not a string", () => {
  assert.throws(
    () => expectMatch("header timestamp", 42, /^\d{4}-/),
    /header timestamp: expected a string, actual number/,
  );
});

test("expectMatch accepts a string that matches the pattern", () => {
  expectMatch("header timestamp", "2026-01-01T00:00:00Z", /^\d{4}-\d{2}-\d{2}T/);
});
