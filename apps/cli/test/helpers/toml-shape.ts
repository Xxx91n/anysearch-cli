/**
 * Compare parsed TOML shapes, not prototypes.
 *
 * smol-toml 1.9 parses tables into null-prototype objects (a
 * prototype-pollution guard), so `assert.deepEqual` on a parsed value fails
 * against a plain object literal even when every key and value matches. The
 * host-wiring tests care about the data the editor produced, so normalise both
 * sides through JSON first — that strips the prototype and keeps the shape.
 */
export function shapeOf(value: unknown): unknown {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}
