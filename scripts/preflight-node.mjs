// Whether a node version can import the .ts validator the backfill group needs:
// type stripping is on by default from 22.18 on the 22 line and from 23.6 on the
// 23 line, so 23.0-23.5 still needs a flag. A pure function over the version
// string, so the gate's threshold and the tests that pin it read the same rule.

/** True when `version` ("22.17.0") cannot import a .ts file without a flag. */
export function nodeTooOldToStripTypes(version) {
  const [major, minor = 0] = version.split(".").map(Number);
  return major < 22 || (major === 22 && minor < 18) || (major === 23 && minor < 6);
}
