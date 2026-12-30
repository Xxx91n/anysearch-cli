// Test-only ESM resolve hook: fails one target chosen by register-fail-import.mjs.
let target = "";

export function initialize(data) {
  const value = data?.target ?? process.env.FAIL_IMPORT ?? "";
  target = typeof value === "string" ? value : "";
}

function matches(specifier) {
  if (target === "") return false;
  const clean = specifier.replace(/^file:\/\//, "").replace(/[?#].*$/, "");
  return clean === target
    || clean === target + ".js"
    || clean === target + ".ts"
    || clean.endsWith("/" + target)
    || clean.endsWith("/" + target + ".js")
    || clean.endsWith("/" + target + ".ts");
}

export async function resolve(specifier, context, nextResolve) {
  if (matches(specifier)) {
    throw new Error("simulated load failure for " + specifier);
  }
  return nextResolve(specifier, context);
}
