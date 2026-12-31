// Test-only preload: register the resolve hook that fails one dynamic import.
import { register } from "node:module";

register(new URL("./fail-import-resolve.mjs", import.meta.url).href, import.meta.url, {
  data: { target: process.env.FAIL_IMPORT ?? "" },
});
