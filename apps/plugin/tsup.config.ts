import { defineConfig, type Options } from "tsup";
import { NATIVE_EXTERNALS } from "./scripts/externals.mjs";

export const pluginBuildOptions: Options = {
  // ponytail: four entries — src/index.ts (side-effect-free barrel re-export,
  // referenced by package.json "main"/"exports"), src/capabilities.ts (the
  // capability table; package.json exposes it as its own "./capabilities"
  // subpath for the CLI's read-only skill), src/host-catalog.ts (the host
  // protocol table; "./host-catalog" is what the CLI's host wiring reads), and
  // src/server/index.ts (long-running HTTP server, side-effect on import, only
  // used via bin spawn). Collapsing them into one entry made
  // require('@anysearch-cli/plugin') launch an HTTP server and crash on
  // EADDRINUSE.
  entry: ["src/index.ts", "src/capabilities.ts", "src/host-catalog.ts", "src/server/index.ts"],
  format: ["cjs"],
  target: "es2022",
  platform: "node",
  sourcemap: false,
  clean: true,
  dts: false,
  // ponytail: package.json main/exports point to ./dist/index.cjs (including the
  // "./hooks/*" subpaths). tsup would default to .js for cjs when package.json has
  // no "type": "module", so force .cjs extension to keep exports consistent.
  outExtension() {
    return { js: ".cjs" };
  },
  noExternal: [
    "@anysearch-cli/kernel",
    "@anysearch-cli/retriever",
    "@anysearch-cli/store",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@sinclair/typebox",
  ],
  external: NATIVE_EXTERNALS,
};

export default defineConfig(pluginBuildOptions);
