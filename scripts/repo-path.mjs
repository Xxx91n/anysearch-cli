import path from "node:path";

export function isWithinRoot(rootReal, real) {
  const rel = path.relative(rootReal, real);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
