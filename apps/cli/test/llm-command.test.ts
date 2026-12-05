// #357 — `ans llm` 和 `ans llm check` 也是「自己读过文件、又让解析器再读一遍」的
// 调用方：同一份凭据文件坏掉时，解析器打一句 `[config] …not valid JSON…`，列表再打
// 一句 `Credentials file: BROKEN - …`，一件事说两遍。现在整条命令读一次，这句话只由
// 列表自己说。
//
// Run: pnpm --filter @anysearch-cli/cli test

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLlm } from "../src/commands/llm";

/** Everything that could point the listing at a real key, so only the file matters. */
const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "ANS_LLM_API_KEY",
  "ANS_LLM_PROVIDER",
  "ANS_LLM_MODEL",
  "ANS_LLM_BASE_URL",
  "ANS_LLM_API",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
];

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  let out = "";
  const sink = (chunk: unknown) => { out += String(chunk); return true; };
  process.stdout.write = sink as typeof process.stdout.write;
  process.stderr.write = sink as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, out };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

/** A temp home with every LLM env var cleared, so the catalog check sees no custom endpoint. */
async function withCleanHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ans-llm-914-"));
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    await run(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

test("ans llm set 打出的命令名来自常量，占位符不会漏到输出里（#573）", async () => {
  await withCleanHome(async () => {
    const { code, out } = await capture(() => runLlm(["set", "openai", "gpt-5"]));
    assert.equal(code, 0, out);
    assert.match(out, /ans auth set openai/, "the command is named for this provider：" + out);
    assert.doesNotMatch(out, /<provider>/, "the placeholder never reaches the user：" + out);
  });
});

test("ans llm 首页只列厂商和凭据状态（#914）", async () => {
  await withCleanHome(async () => {
    const { code, out } = await capture(() => runLlm([]));
    assert.equal(code, 0, out);
    const providerLines = out.split("\n").filter((line) => /^  (openai|anthropic|google) \[/.test(line));
    assert.equal(providerLines.length, 3, out);
    assert.ok(providerLines.every((line) => !/gpt|claude|gemini/i.test(line)), "首页不再列模型：\n" + out);
  });
});

test("ans llm set 省略模型名时退 2 并提示补填（#914）", async () => {
  await withCleanHome(async () => {
    const { code, out } = await capture(() => runLlm(["set", "openai"]));
    assert.equal(code, 2, out);
    assert.match(out, /Model is required for openai/);
    assert.match(out, /ans llm models openai/);
  });
});

test("ans llm models 读 PI 目录并显示上下文窗口（#914）", async () => {
  await withCleanHome(async () => {
    const { code, out } = await capture(() => runLlm(["models", "openai"]));
    assert.equal(code, 0, out);
    assert.match(out, /gpt-5\s+\d+ tokens/);
    assert.doesNotMatch(out, /gpt-5-codex/, "死条目不再出现：\n" + out);
  });
});

test("ans llm set 官方直连拒绝目录外的模型（#914）", async () => {
  await withCleanHome(async (home) => {
    const { code, out } = await capture(() => runLlm(["set", "openai", "gpt-5-codex"]));
    assert.equal(code, 2, out);
    assert.match(out, /Unknown model for openai: "gpt-5-codex"/);
    assert.match(out, /ans llm models openai/);
    assert.equal(existsSync(join(home, ".ans", "config.toml")), false, "拒绝时不写配置");
  });
});

test("ans llm set 自定义端点跳过目录校验（#914）", async () => {
  await withCleanHome(async () => {
    process.env.ANS_LLM_BASE_URL = "http://127.0.0.1:9/v1";
    process.env.ANS_LLM_API = "chat";
    const { code, out } = await capture(() => runLlm(["set", "openai", "custom-model"]));
    assert.equal(code, 0, out);
    assert.match(out, /Setting LLM provider: openai\/custom-model/);
    assert.match(out, /not checked against the PI catalog/, "an env-only endpoint must say the id was not checked");
  });
});

test("ans llm set 只有 baseUrl 没有 api 时当场拒绝（#914）", async () => {
  await withCleanHome(async (home) => {
    process.env.ANS_LLM_BASE_URL = "http://127.0.0.1:9/v1";
    const { code, out } = await capture(() => runLlm(["set", "openai", "custom-model"]));
    assert.equal(code, 2, out, "a bare baseUrl cannot start, so set must not write it");
    assert.match(out, /Custom endpoint from ANS_LLM_BASE_URL is missing api/);
    assert.match(out, /set ANS_LLM_API=chat \/ messages \/ responses/);
    assert.equal(existsSync(join(home, ".ans", "config.toml")), false);
  });
});

test("ans llm set 的用户级 baseUrl 缺 api 时让用户改文件（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\nbase_url = "https://custom.example/v1"\n',
      "utf8",
    );
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from the user config file is missing api/);
    assert.match(out, /add a line api = "chat" \(or messages \/ responses\) under \[llm\]/);
    assert.doesNotMatch(out, /set ANS_LLM_API/, "a file value is fixed in the file, not the environment");
  });
});

test("ans llm set 的 api 值非法时说清是非法而不是没写（#914）", async () => {
  await withCleanHome(async (home) => {
    process.env.ANS_LLM_BASE_URL = "http://127.0.0.1:9/v1";
    process.env.ANS_LLM_API = "grpc";
    const { code, out } = await capture(() => runLlm(["set", "openai", "custom-model"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from ANS_LLM_BASE_URL has an invalid api value/);
    assert.match(out, /change ANS_LLM_API to chat \/ messages \/ responses/);
    assert.equal(existsSync(join(home, ".ans", "config.toml")), false);
  });
});

test("ans llm set 的文件 baseUrl + 文件坏 api 时让人改这一行（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\nbase_url = "https://custom.example/v1"\napi = "grpc"\n',
      "utf8",
    );
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from the user config file has an invalid api value/);
    assert.match(out, /change api = "chat" \(or messages \/ responses\) under \[llm\]/);
    assert.doesNotMatch(out, /add a line api/, "TOML cannot repeat the api key");
  });
});

test("ans llm set 的文件 baseUrl + 文件空 api 时也让人改这一行（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\nbase_url = "https://custom.example/v1"\napi = ""\n',
      "utf8",
    );
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from the user config file has an invalid api value/);
    assert.match(out, /change api = "chat" \(or messages \/ responses\) under \[llm\]/);
    assert.doesNotMatch(out, /add a line api/, "TOML cannot repeat the api key");
  });
});

test("ans llm set 的用户配置文件坏时先说修文件（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(join(home, ".ans", "config.toml"), '[llm\nprovider = "openai"\n', "utf8");
    process.env.ANS_LLM_BASE_URL = "https://custom.example/v1";
    const { code, out } = await capture(() => runLlm(["set", "openai", "gpt-5"]));
    assert.equal(code, 2, out);
    assert.match(out, /user config file cannot be parsed; fix it first/);
    assert.doesNotMatch(out, /add a line api|change api =/, "a file that cannot parse needs fixing first");
  });
});

test("ans llm set 的用户配置文件读不出来时先说检查权限（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    mkdirSync(join(home, ".ans", "config.toml"), { recursive: true });
    process.env.ANS_LLM_BASE_URL = "https://custom.example/v1";
    const { code, out } = await capture(() => runLlm(["set", "openai", "gpt-5"]));
    assert.equal(code, 2, out);
    assert.match(out, /user config file cannot be read; check its permissions or path/);
    assert.doesNotMatch(out, /cannot be parsed/, "a directory is not a TOML parse failure");
  });
});

test("ans llm set 两层 api 都坏时先修生效的环境变量（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\nbase_url = "https://custom.example/v1"\napi = ""\n',
      "utf8",
    );
    process.env.ANS_LLM_API = "grpc";
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /change ANS_LLM_API to chat \/ messages \/ responses/);
    assert.doesNotMatch(out, /add a line api|change api =/, "env wins, so fixing env is enough to start now");
  });
});

test("ans llm set 的文件 baseUrl + env 坏 api 时让人改环境变量（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\nbase_url = "https://custom.example/v1"\n',
      "utf8",
    );
    process.env.ANS_LLM_API = "grpc";
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from the user config file has an invalid api value/);
    assert.match(out, /change ANS_LLM_API to chat \/ messages \/ responses/);
    assert.doesNotMatch(out, /add a line api/, "the bad value came from the environment, not the file");
  });
});

test("ans llm set 的 env baseUrl + 文件坏 api 时指到文件（#914）", async () => {
  await withCleanHome(async (home) => {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(
      join(home, ".ans", "config.toml"),
      '[llm]\nprovider = "openai"\nmodel = "gpt-5"\napi = "grpc"\n',
      "utf8",
    );
    process.env.ANS_LLM_BASE_URL = "https://custom.example/v1";
    const { code, out } = await capture(() => runLlm(["set", "anthropic", "claude-sonnet-4-6"]));
    assert.equal(code, 2, out);
    assert.match(out, /Custom endpoint from ANS_LLM_BASE_URL has an invalid api value/);
    assert.match(out, /change api = "chat" \(or messages \/ responses\) in the user config file under \[llm\]/);
    assert.doesNotMatch(out, /set ANS_LLM_API/, "the bad value came from the file, not the environment");
  });
});

test("ans llm 拒绝原型键当 provider（#914）", async () => {
  await withCleanHome(async (home) => {
    for (const args of [["set", "toString", "gpt-5"], ["models", "toString"]]) {
      const { code, out } = await capture(() => runLlm(args));
      assert.equal(code, 2, out);
      assert.match(out, /Unknown LLM provider: "toString"/);
    }
    assert.equal(existsSync(join(home, ".ans", "config.toml")), false, "原型键不能被写进配置");
  });
});

test("ans llm：坏凭据文件只说一句；清单退 0，check 仍退 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "ans-llm-357-"));
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    mkdirSync(join(home, ".ans"), { recursive: true });
    writeFileSync(join(home, ".ans", "credentials.json"), "not json", "utf8");

    for (const [args, expectedCode] of [[[], 0], [["check"], 1]] as const) {
      const { code, out } = await capture(() => runLlm([...args]));
      // #579: the listing reports state and always exits 0; `check` is the
      // command that asks "can I use this?" and still fails on the file.
      assert.equal(code, expectedCode, out);
      // One sentence carries the fault and the way out; the count ignores case,
      // which is how the duplicate this test missed got past it (#550).
      assert.match(out, /fix or remove the file, then retry/, "the way out：" + out);
      assert.equal((out.match(/fix or remove/gi) ?? []).length, 1, "修法只说一次：" + out);
      assert.doesNotMatch(out, /ans auth repair/, "repair cannot keep anything from a file that will not parse：" + out);
      const faultLines = out.split("\n").filter((line) => line.includes("not valid JSON"));
      assert.equal(faultLines.length, 1, "args " + JSON.stringify(args) + " 只能说一次：\n" + out);
      assert.match(faultLines[0]!, /Credentials file: BROKEN/);
      // The file is broken, so whether a provider has a key is unknown - "NO KEY"
      // is the same lie `ans auth` stopped telling (#537).
      assert.doesNotMatch(out, /NO KEY/, "坏文件时不能报没配：\n" + out);
      assert.match(out, /BROKEN \(the credential file could not be read\)/, out);
    }

    // A record fault is a different fact: the file was read, one entry was not,
    // and the repair path keeps the rest. Saying "could not be read" here would
    // hide it.
    writeFileSync(join(home, ".ans", "credentials.json"), JSON.stringify({
      bindings: [{ provider: "openai", apiKey: "[redacted]" }, { provider: "anthropic" }],
    }), "utf8");
    for (const [args, expectedCode] of [[[], 0], [["check"], 1]] as const) {
      const { code, out } = await capture(() => runLlm([...args]));
      assert.equal(code, expectedCode, out);
      assert.match(out, /BROKEN \(one record cannot be read\)/, out);
      assert.doesNotMatch(out, /NO KEY/, "坏记录时也不能报没配：\n" + out);
      // The way out rides on the `Credentials file: BROKEN` line; a per-provider
      // label that repeated it would say it once per provider.
      assert.equal((out.match(/ans auth repair/g) ?? []).length, 1, "修法只说一次：\n" + out);
    }

    // A healthy file still exits 0: the failure above comes from the file, not
    // from the command deciding to fail whenever it prints something.
    writeFileSync(join(home, ".ans", "credentials.json"), JSON.stringify({
      bindings: [{ provider: "openai", apiKey: "[redacted]" }],
    }), "utf8");
    for (const args of [[], ["check"]]) {
      const healthy = await capture(() => runLlm(args));
      assert.equal(healthy.code, 0, "args " + JSON.stringify(args) + "：" + healthy.out);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("ans llm 的 Files: 行给两条路径、六个状态标签、ignored 和不是表说明", async () => {
  const home = mkdtempSync(join(tmpdir(), "ans-llm-579-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "ans-llm-579-proj-"));
  const userPath = join(home, ".ans", "config.toml");
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const savedCwd = process.cwd();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.chdir(cwd);
  // macOS tmpdir is a symlink: the command resolves the project path from the
  // real cwd, so the expected path must be the real one too.
  const projectPath = join(process.cwd(), ".ans", "config.toml");
  try {
    mkdirSync(join(home, ".ans"), { recursive: true });
    const cases: Array<[string, string | undefined]> = [
      ["missing", undefined],
      ["empty", ""],
      ["no [llm]", '[other]\nx = "y"\n'],
      ["half", '[llm]\nprovider = "openai"\n'],
      ["ok", '[llm]\nprovider = "openai"\nmodel = "gpt-5"\n'],
      ["broken", '[llm\nprovider = "openai"\n'],
    ];
    for (const [label, toml] of cases) {
      if (toml === undefined) rmSync(userPath, { force: true });
      else writeFileSync(userPath, toml, "utf8");
      const { code, out } = await capture(() => runLlm([]));
      assert.equal(code, 0, label + " 的清单必须退 0：\n" + out);
      const line = out.split("\n").find((l) => l.startsWith("Files:"));
      assert.ok(line, "missing Files: line for " + label + "：\n" + out);
      assert.ok(line.includes("user " + userPath + " [" + label + "]"), label + "：\n" + line);
      assert.ok(line.includes("project " + projectPath + " [missing]"), "另一层同样要出现：\n" + line);
    }

    // A dropped key and a half-configured project file share the same line.
    writeFileSync(userPath, '[llm]\nprovider = "openai"\nmodel = "gpt-5"\napi_key = "sk-LIST-SENTINEL"\n', "utf8");
    mkdirSync(join(cwd, ".ans"), { recursive: true });
    writeFileSync(projectPath, '[llm]\nprovider = "google"\nbase_url = "https://project-only.example/v1"\n', "utf8");
    const okHalf = await capture(() => runLlm([]));
    assert.equal(okHalf.code, 0, okHalf.out);
    const ignoredLine = okHalf.out.split("\n").find((l) => l.startsWith("Files:"));
    assert.ok(ignoredLine?.includes("user " + userPath + " [ok]"), ignoredLine);
    assert.ok(ignoredLine?.includes("project " + projectPath + " [half]"), ignoredLine);
    assert.ok(ignoredLine?.includes('(ignored: user:"api_key", project:"base_url")'), ignoredLine);
    assert.ok(!okHalf.out.includes("sk-LIST-SENTINEL"), "清单不能打出 key 值：\n" + okHalf.out);

    // `[llm]` that is not a table keeps the `no [llm]` label and says why.
    writeFileSync(userPath, 'llm = "not a table"\n', "utf8");
    const notTable = await capture(() => runLlm([]));
    assert.equal(notTable.code, 0, notTable.out);
    const notTableLine = notTable.out.split("\n").find((l) => l.startsWith("Files:"));
    assert.ok(notTableLine?.includes("user " + userPath + " [no [llm]]"), notTableLine);
    assert.ok(notTableLine?.includes("([llm] is not a table: user)"), notTableLine);

    // A quoted TOML key can decode to an ANSI escape; the listing must not
    // forward it to the terminal.
    rmSync(projectPath, { force: true });
    writeFileSync(userPath, '[llm]\nprovider = "openai"\nmodel = "gpt-5"\n"\\u001b[2Kpwn" = "x"\n', "utf8");
    const hostile = await capture(() => runLlm([]));
    assert.equal(hostile.code, 0, hostile.out);
    assert.ok(hostile.out.includes('(ignored: user:"[2Kpwn")'), hostile.out);
    assert.ok(!hostile.out.includes("\u001b"), "终端不能被配置里的键名注入控制符：\n" + hostile.out);
  } finally {
    process.chdir(savedCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("ans llm 的用法错误退 2", async () => {
  const { code } = await capture(() => runLlm(["not-a-subcommand"]));
  assert.equal(code, 2);
});
