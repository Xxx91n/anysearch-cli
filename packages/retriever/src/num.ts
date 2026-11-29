// A positive whole number: shape only. A caller using one as a timer budget
// still has to hold it under the setTimeout ceiling itself.
export function isPositiveWholeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0;
}

// A plain decimal integer: digits only, and a safe integer once converted.
// Number() alone reads "0x10" as 16 and rounds anything past 2^53 to a value
// nobody wrote. No trimming: " 9 " is not a plain decimal.
export function parseDecimalInt(raw: string): number | undefined {
  if (!/^[0-9]+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}
