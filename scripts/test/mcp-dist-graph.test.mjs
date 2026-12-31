// scripts/mcp-dist-graph.mjs: built MCP dists keep HTTP-only deps lazy.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { checkMcpDistGraph, DIST_DIRS, parseModuleImports } from "../mcp-dist-graph.mjs";

function makeRepo(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "mcp-dist-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of DIST_DIRS) {
    const files = {
      "index.js": [
        "import { VERSION } from \"./shared.js\";",
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadHttp = () => import(\"./chunk-http.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
        "export const version = VERSION;",
      ].join("\n"),
      "shared.js": [
        "import { readFileSync } from \"node:fs\";",
        "export const VERSION = \"0.0.0\";",
        "export const read = (p) => readFileSync(p, \"utf8\");",
      ].join("\n"),
      "chunk-stdio.js": [
        "import { McpServer } from \"@modelcontextprotocol/server\";",
        "import { StdioServerTransport } from \"@modelcontextprotocol/server/stdio\";",
        "import { VERSION } from \"./shared.js\";",
        "export const runServer = () => [McpServer, StdioServerTransport, VERSION];",
      ].join("\n"),
      "chunk-http.js": [
        "import express from \"express\";",
        "import { NodeStreamableHTTPServerTransport } from \"@modelcontextprotocol/node\";",
        "import { VERSION } from \"./shared.js\";",
        "export const runHttp = () => [express, NodeStreamableHTTPServerTransport, VERSION];",
      ].join("\n"),
      "chunk-bridge.js": [
        "import { spawn } from \"node:child_process\";",
        "import { VERSION } from \"./shared.js\";",
        "const marker = \"[ans-mcp bridge] \";",
        "export const runBridge = () => [spawn, VERSION, marker];",
      ].join("\n"),
      ...(overrides.files ?? {}),
    };
    const dist = join(root, dir);
    mkdirSync(dist, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      if (content === null) continue;
      const file = join(dist, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, "utf8");
    }
  }
  if (overrides.removeDist) {
    rmSync(join(root, overrides.removeDist), { recursive: true, force: true });
  }
  return root;
}

test("a split dist passes and reports the stdio, HTTP and bridge chunks", (t) => {
  const root = makeRepo(t);
  const result = checkMcpDistGraph(root);
  assert.deepEqual(result.violations, []);
  assert.equal(result.dists.length, 2);
  for (const dist of result.dists) {
    assert.deepEqual(dist.stdio, ["chunk-stdio.js"]);
    assert.deepEqual(dist.http, ["chunk-http.js"]);
    assert.deepEqual(dist.bridge, ["chunk-bridge.js"]);
  }
});

test("index.js statically importing express or the HTTP SDK fails", (t) => {
  for (const specifier of ["express", "@modelcontextprotocol/node"]) {
    const root = makeRepo(t, {
      files: {
        "index.js": [
          "import httpOnly from " + JSON.stringify(specifier) + ";",
          "export const loadHttp = () => import(\"./chunk-http.js\");",
          "export const loadStdio = () => import(\"./chunk-stdio.js\");",
          "export const loadBridge = () => import(\"./chunk-bridge.js\");",
          "export const value = httpOnly;",
        ].join("\n"),
      },
    });
    const result = checkMcpDistGraph(root);
    assert.match(
      result.violations.join("\n"),
      new RegExp("index\\.js static graph imports HTTP-only " + specifier.replace("/", "\\/")),
    );
  }
});

test("stdio chunk statically importing HTTP-only deps fails", (t) => {
  const root = makeRepo(t, {
    files: {
      "chunk-stdio.js": [
        "import { McpServer } from \"@modelcontextprotocol/server\";",
        "import { StdioServerTransport } from \"@modelcontextprotocol/server/stdio\";",
        "import { NodeStreamableHTTPServerTransport } from \"@modelcontextprotocol/node\";",
        "export const runServer = () => [McpServer, StdioServerTransport, NodeStreamableHTTPServerTransport];",
      ].join("\n"),
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /stdio chunk graph imports HTTP-only @modelcontextprotocol\/node/);
});

test("bridge chunk may import only Node builtins", (t) => {
  for (const [name, specifier] of [
    ["express", "express"],
    ["MCP SDK", "@modelcontextprotocol/server"],
    ["SQLite", "better-sqlite3"],
  ]) {
    const root = makeRepo(t, {
      files: {
        "chunk-bridge.js": [
          "import { spawn } from \"node:child_process\";",
          "import thing from \"" + specifier + "\";",
          "const marker = \"[ans-mcp bridge] \";",
          "export const runBridge = () => [spawn, thing, marker];",
        ].join("\n"),
      },
    });
    const result = checkMcpDistGraph(root);
    assert.match(
      result.violations.join("\n"),
      new RegExp("bridge chunk graph imports (?:HTTP-only|non-builtin) " + specifier.replace("/", "\\/")),
      name,
    );
  }
});

test("a bridge chunk carrying the marker more than once is rejected", (t) => {
  const root = makeRepo(t, {
    files: {
      "chunk-bridge-2.js": "const marker = \"[ans-mcp bridge] \";\nexport const runBridge = () => marker;\n",
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /expected exactly one bridge chunk .* found 2/);
});

test("the HTTP chunk must be lazy, not in index.js's static graph", (t) => {
  const root = makeRepo(t, {
    files: {
      "index.js": [
        "import \"./chunk-http.js\";",
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
      ].join("\n"),
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /HTTP chunk chunk-http\.js is in index\.js's static graph/);
});

test("stdio and bridge chunks must load lazily, not from index.js's static graph", (t) => {
  for (const chunk of ["chunk-stdio.js", "chunk-bridge.js"]) {
    const root = makeRepo(t, {
      files: {
        "index.js": [
          "import \"./" + chunk + "\";",
          "export const loadStdio = () => import(\"./chunk-stdio.js\");",
          "export const loadHttp = () => import(\"./chunk-http.js\");",
          "export const loadBridge = () => import(\"./chunk-bridge.js\");",
        ].join("\n"),
      },
    });
    const result = checkMcpDistGraph(root);
    const label = chunk === "chunk-stdio.js" ? "stdio" : "bridge";
    assert.match(
      result.violations.join("\n"),
      new RegExp(label + " chunk " + chunk.replace(".", "\\.") + " is in index\\.js's static graph"),
    );
  }
});

test("only the HTTP mode chunk may reach the HTTP-only dependencies", (t) => {
  const root = makeRepo(t, {
    files: {
      "index.js": [
        "export const loadStatus = () => import(\"./chunk-status.js\");",
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadHttp = () => import(\"./chunk-http.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
      ].join("\n"),
      "chunk-status.js": "import \"./chunk-http.js\";\nexport const runMcpStatus = () => 0;\n",
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(
    result.violations.join("\n"),
    /expected exactly one index\.js dynamic import target to reach the HTTP chunk, found 2/,
  );
});

test("index.js static graph must not pull in non-builtin modules for the --help fast path", (t) => {
  for (const [label, content, pattern] of [
    [
      "static",
      "import Database from \"better-sqlite3\";\nexport const db = Database;\n",
      /index\.js static graph imports non-builtin better-sqlite3 \(index-shared\.js\)/,
    ],
    [
      "dynamic",
      "export const load = () => import(\"@tavily/core\");\n",
      /index\.js static graph dynamically imports non-builtin @tavily\/core \(index-shared\.js\)/,
    ],
  ]) {
    const root = makeRepo(t, {
      files: {
        "index.js": [
          "import \"./index-shared.js\";",
          "export const loadStdio = () => import(\"./chunk-stdio.js\");",
          "export const loadHttp = () => import(\"./chunk-http.js\");",
          "export const loadBridge = () => import(\"./chunk-bridge.js\");",
        ].join("\n"),
        "index-shared.js": content,
      },
    });
    const result = checkMcpDistGraph(root);
    assert.match(result.violations.join("\n"), pattern, label);
  }
});

test("a non-literal dynamic import in the entry or a mode chunk fails", (t) => {
  for (const [file, content] of [
    ["index.js", [
      "export const loadStdio = () => import(\"./chunk-stdio.js\");",
      "export const loadHttp = () => import(\"./chunk-http.js\");",
      "export const loadBridge = () => import(\"./chunk-bridge.js\");",
      "export const loadAny = (name) => import(name);",
    ].join("\n")],
    ["chunk-http.js", [
      "import express from \"express\";",
      "import { NodeStreamableHTTPServerTransport } from \"@modelcontextprotocol/node\";",
      "export const loadAny = (name) => import(name);",
      "export const runHttp = () => [express, NodeStreamableHTTPServerTransport];",
    ].join("\n")],
  ]) {
    const root = makeRepo(t, { files: { [file]: content } });
    const result = checkMcpDistGraph(root);
    assert.match(result.violations.join("\n"), new RegExp(file.replace(".", "\\.") + " has a non-literal dynamic import"), file);
  }
});

test("dynamic imports cannot smuggle HTTP-only deps into index or stdio", (t) => {
  const indexRoot = makeRepo(t, {
    files: {
      "index.js": [
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadHttp = () => import(\"./chunk-http.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
        "export const sneaky = () => import(\"express\");",
      ].join("\n"),
    },
  });
  assert.match(
    checkMcpDistGraph(indexRoot).violations.join("\n"),
    /index\.js static graph dynamically imports HTTP-only express/,
  );

  const stdioRoot = makeRepo(t, {
    files: {
      "chunk-stdio.js": [
        "import { McpServer } from \"@modelcontextprotocol/server\";",
        "import { StdioServerTransport } from \"@modelcontextprotocol/server/stdio\";",
        "export const sneaky = () => import(\"@modelcontextprotocol/node\");",
        "export const runServer = () => [McpServer, StdioServerTransport];",
      ].join("\n"),
    },
  });
  assert.match(
    checkMcpDistGraph(stdioRoot).violations.join("\n"),
    /stdio chunk graph imports HTTP-only @modelcontextprotocol\/node/,
  );
});

test("the bridge chunk may not dynamically import a heavy local chunk", (t) => {
  const root = makeRepo(t, {
    files: {
      "chunk-bridge.js": [
        "import { spawn } from \"node:child_process\";",
        "const marker = \"[ans-mcp bridge] \";",
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const runBridge = () => [spawn, marker, loadStdio];",
      ].join("\n"),
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /bridge chunk graph imports non-builtin @modelcontextprotocol\/server/);
});

test("an orphan HTTP chunk not loaded by any dynamic import is rejected", (t) => {
  const root = makeRepo(t, {
    files: {
      "index.js": [
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
      ].join("\n"),
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /HTTP chunk chunk-http\.js is not reachable from an index\.js dynamic import/);
});

test("a dist with no HTTP chunk fails instead of passing silently", (t) => {
  const root = makeRepo(t, {
    files: {
      "chunk-http.js": "import { VERSION } from \"./shared.js\";\nexport const runHttp = () => VERSION;\n",
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /no chunk imports express or @modelcontextprotocol\/node/);
});

test("unresolved, escaping and non-adjacent chunk imports are rejected", (t) => {
  const missing = makeRepo(t, {
    files: {
      "index.js": "export const load = () => import(\"./missing-chunk.js\");\n",
    },
  });
  assert.match(checkMcpDistGraph(missing).violations.join("\n"), /dynamic import "\.\/missing-chunk\.js" does not resolve/);

  const escaping = makeRepo(t, {
    files: {
      "index.js": "import \"../../../outside.js\";\n",
    },
  });
  writeFileSync(join(escaping, "outside.js"), "export const x = 1;\n", "utf8");
  assert.match(checkMcpDistGraph(escaping).violations.join("\n"), /static import "\.\.\/\.\.\/\.\.\/outside\.js" escapes the dist directory/);

  const absOutside = join(escaping, "outside.js");
  for (const specifier of [absOutside, pathToFileURL(absOutside).href]) {
    for (const dir of DIST_DIRS) {
      writeFileSync(join(escaping, dir, "index.js"), "import " + JSON.stringify(specifier) + ";\n", "utf8");
    }
    assert.match(
      checkMcpDistGraph(escaping).violations.join("\n"),
      /must be relative to the dist directory/,
      specifier,
    );
  }
  for (const dir of DIST_DIRS) {
    for (const other of DIST_DIRS) {
      writeFileSync(
        join(escaping, other, "index.js"),
        "import { VERSION } from \"./shared.js\";\nexport const loadStdio = () => import(\"./chunk-stdio.js\");\nexport const loadHttp = () => import(\"./chunk-http.js\");\nexport const loadBridge = () => import(\"./chunk-bridge.js\");\nexport const version = VERSION;\n",
        "utf8",
      );
    }
    const absInside = join(escaping, dir, "chunk-http.js");
    for (const specifier of [absInside, pathToFileURL(absInside).href]) {
      writeFileSync(join(escaping, dir, "index.js"), "import " + JSON.stringify(specifier) + ";\n", "utf8");
      assert.match(
        checkMcpDistGraph(escaping).violations.join("\n"),
        /must be relative to the dist directory/,
        specifier,
      );
    }
  }

  const nested = makeRepo(t, {
    files: {
      "sub/chunk.js": "export const x = 1;\n",
      "index.js": "export const load = () => import(\"./sub/chunk.js\");\n",
    },
  });
  assert.match(checkMcpDistGraph(nested).violations.join("\n"), /is not a top-level dist chunk/);
});

test("a missing dist directory is a failure", (t) => {
  const root = makeRepo(t, { removeDist: "apps/cli/mcp/dist" });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /apps\/cli\/mcp\/dist: dist directory is missing/);
  assert.equal(result.dists[0].dir, "apps/mcp/dist");
  assert.equal(result.dists[1].dir, "apps/cli/mcp/dist");
});

test("parseModuleImports reads static, re-export and dynamic imports", () => {
  const code = [
    "import express, { type Request } from \"express\";",
    "import \"./side.js\";",
    "import * as ns from \"@modelcontextprotocol/server\";",
    "export * from \"./re.js\";",
    "export { a as b } from \"./re2.js\";",
    "const url = import.meta.url;",
    "const load = () => import(\"./chunk.js\");",
    "const ext = () => import(\"@earendil-works/pi-ai\");",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static.sort(), [
    "./re.js",
    "./re2.js",
    "./side.js",
    "@modelcontextprotocol/server",
    "express",
  ]);
  assert.deepEqual(imports.dynamic.sort(), ["./chunk.js", "@earendil-works/pi-ai"]);
  assert.equal(imports.dynamicNonLiteral, 0);
});

test("parseModuleImports counts variable and concatenated dynamic imports as non-literal", () => {
  const code = [
    "const a = import(path);",
    "const b = import(\"./x.js\" + suffix);",
    "const c = import(\"./ok.js\");",
    "const d = import(\"./attrs.js\", { with: { type: \"json\" } });",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.dynamic.sort(), ["./attrs.js", "./ok.js"]);
  assert.equal(imports.dynamicNonLiteral, 2);
});

test("parseModuleImports follows long static import lists", () => {
  const names = Array.from({ length: 150 }, (_, i) => "name" + i);
  const code = [
    "import {",
    "  " + names.join(",\n  ") + ",",
    "} from \"express\";",
    "import \"./side.js\";",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static.sort(), ["./side.js", "express"]);
});

test("parseModuleImports sees dynamic imports inside template expressions", () => {
  const code = [
    "const a = `${import(path)}`;",
    "const b = `${import(\"./ok.js\")}`;",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.dynamic, ["./ok.js"]);
  assert.equal(imports.dynamicNonLiteral, 1);
});

test("parseModuleImports treats a no-substitution template dynamic import as literal", () => {
  const code = [
    "const a = import(`./ok.js`);",
    "const b = import(/* webpackChunkName */ \"./commented.js\");",
    "const c = import(",
    "  \"./multiline.js\"",
    ");",
    "const d = import(`./x/${n}.js`);",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.dynamic.sort(), ["./commented.js", "./multiline.js", "./ok.js"]);
  assert.equal(imports.dynamicNonLiteral, 1);
});

test("parseModuleImports treats regex literals after control parentheses as regexes", () => {
  const code = [
    "if (s) /import(\"express\")/.test(s);",
    "while (s) /import x from \"express\"/.test(s);",
    "const real = () => import(\"./real.js\");",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static, []);
  assert.deepEqual(imports.dynamic, ["./real.js"]);
  assert.equal(imports.dynamicNonLiteral, 0);
});

test("parseModuleImports treats regex literals after a block as regexes", () => {
  const code = [
    "function f() {} /import(\"express\")/.test(s);",
    "class C {} /import(\"zod\")/.test(s);",
    "const real = () => import(\"./real.js\");",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static, []);
  assert.deepEqual(imports.dynamic, ["./real.js"]);
});

test("parseModuleImports decodes control and invalid escapes without throwing", () => {
  const code = [
    "const a = import(\"./a\\0b.js\");",
    "const b = import(\"./line\\\r\ncont.js\");",
    "const c = import(\"./bad\\xzz.js\");",
    "const d = import(\"./bad\\u12.js\");",
    "const real = () => import(\"./real.js\");",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.dynamic.sort(), [
    "./a\0b.js",
    "./badu12.js",
    "./badxzz.js",
    "./linecont.js",
    "./real.js",
  ]);
  assert.equal(imports.dynamicNonLiteral, 0);
});

test("parseModuleImports keeps static imports after division following an object literal", () => {
  const code = [
    "const ratio = {} / 2; import express from \"express\";",
    "const ratio2 = { a: 1 } / 2; import { z } from \"zod\";",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static.sort(), ["express", "zod"]);
});

test("parseModuleImports reads re-exports whose binding is named import or export", () => {
  const code = [
    "export { import as runHttp } from \"./chunk-http.js\";",
    "import { export as x } from \"express\";",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static.sort(), ["./chunk-http.js", "express"]);
});

test("parseModuleImports decodes string and template escapes in specifiers", () => {
  const code = [
    "const a = import(\"./a\\x2ejs\");",
    "const b = import(`./b\\u002ejs`);",
    "const c = import(`./c\\x2ejs`);",
    "const d = import(\"\\u002e/chunk.js\");",
    "const e = import(`./\\${x}.js`);",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.dynamic.sort(), ["./${x}.js", "./a.js", "./b.js", "./c.js", "./chunk.js"]);
  assert.equal(imports.dynamicNonLiteral, 0);
});

test("parseModuleImports ignores import-looking text in comments, strings, templates and regexes", () => {
  const code = [
    "// import express from \"express\";",
    "/* export * from \"./hidden.js\"; */",
    "const text = \"import(\\\"./fake.js\\\")\";",
    "const tpl = `import(\"./tpl.js\") ${text}`;",
    "const re = /import\\(\"x\"\\)/;",
    "const real = () => import(\"./real.js\");",
  ].join("\n");
  const imports = parseModuleImports(code);
  assert.deepEqual(imports.static, []);
  assert.deepEqual(imports.dynamic, ["./real.js"]);
});

test("the checker scans a real build layout with a shared chunk and hash-named files", (t) => {
  const root = makeRepo(t, {
    files: {
      "index.js": [
        "import { VERSION } from \"./chunk-SHARED1.js\";",
        "const runStatus = () => import(\"./chunk-STATUS1.js\");",
        "const runBridge = () => import(\"./chunk-BRIDGE1.js\");",
        "const runHttp = () => import(\"./chunk-HTTP1.js\");",
        "const runServer = () => import(\"./chunk-STDIO1.js\");",
        "export { VERSION, runStatus, runBridge, runHttp, runServer };",
      ].join("\n"),
      "chunk-SHARED1.js": "import { readFileSync } from \"node:fs\";\nexport const VERSION = \"0.4.0\";\nexport const read = () => readFileSync;\n",
      "chunk-STATUS1.js": "import { VERSION } from \"./chunk-SHARED1.js\";\nexport const runMcpStatus = () => VERSION;\n",
      "chunk-BRIDGE1.js": [
        "import { spawn } from \"node:child_process\";",
        "import { VERSION } from \"./chunk-SHARED1.js\";",
        "const marker = \"[ans-mcp bridge] \";",
        "export const runBridge = () => [spawn, VERSION, marker];",
      ].join("\n"),
      "chunk-STDIO1.js": [
        "import { StdioServerTransport } from \"@modelcontextprotocol/server/stdio\";",
        "import { VERSION } from \"./chunk-SHARED1.js\";",
        "export const runServer = () => [StdioServerTransport, VERSION];",
      ].join("\n"),
      "chunk-HTTP1.js": [
        "import express from \"express\";",
        "import { NodeStreamableHTTPServerTransport } from \"@modelcontextprotocol/node\";",
        "import { VERSION } from \"./chunk-SHARED1.js\";",
        "export const runHttp = () => [express, NodeStreamableHTTPServerTransport, VERSION];",
      ].join("\n"),
      "chunk-stdio.js": null,
      "chunk-http.js": null,
      "chunk-bridge.js": null,
      "shared.js": null,
    },
  });
  const result = checkMcpDistGraph(root);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.dists[0].http, ["chunk-HTTP1.js"]);
  assert.deepEqual(result.dists[0].stdio, ["chunk-STDIO1.js"]);
  assert.deepEqual(result.dists[0].bridge, ["chunk-BRIDGE1.js"]);
});

test("static re-exports of the HTTP chunk from index.js are caught", (t) => {
  const root = makeRepo(t, {
    files: {
      "index.js": [
        "export { runHttp } from \"./chunk-http.js\";",
        "export const loadStdio = () => import(\"./chunk-stdio.js\");",
        "export const loadBridge = () => import(\"./chunk-bridge.js\");",
      ].join("\n"),
    },
  });
  const result = checkMcpDistGraph(root);
  assert.match(result.violations.join("\n"), /HTTP chunk chunk-http\.js is in index\.js's static graph/);
});

test("default DIST_DIRS covers both the package and the product copy", () => {
  assert.deepEqual(DIST_DIRS, ["apps/mcp/dist", "apps/cli/mcp/dist"]);
});
