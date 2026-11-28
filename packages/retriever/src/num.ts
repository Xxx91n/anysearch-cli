// A positive whole number: shape only. A caller using one as a timer budget
// still has to hold it under the setTimeout ceiling itself.
export function isPositiveWholeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0;
}
