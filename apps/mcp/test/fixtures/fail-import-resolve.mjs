// Test-only ESM resolve hook: fails one specifier chosen by register-fail-import.mjs.
let target = "";

export function initialize(data) {
  target = typeof data?.target === "string" ? data.target : "";
}

export async function resolve(specifier, context, nextResolve) {
  if (target !== "" && specifier === target) {
    throw new Error("simulated load failure for " + specifier);
  }
  return nextResolve(specifier, context);
}
