// Whether a node version can import the .ts validator the backfill group needs:
// type stripping arrived in 22.18. A pure function over the version string, so
// the gate's threshold and the tests that pin it read the same rule.

/** True when `version` ("22.17.0") cannot import a .ts file. */
export function nodeTooOldToStripTypes(version) {
  const [major, minor] = version.split(".").map(Number);
  return major < 22 || (major === 22 && minor < 18);
}
