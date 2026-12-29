import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MODELS, runModel, selectModels, withConstants, type Model } from "@/scripts/models";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { modelTimeout, spawnHeavyTimeout } from "@/test/shared/timeouts";

// `bun run models` checks the models themselves (the `models` CI job). These
// tests hold them to the code, and the runner to failing when it checked nothing.
// Each search is a process that loads the TypeScript compiler: 1 s of a core,
// several under load, and two at a time.
setDefaultTimeout(modelTimeout());

const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

type Export = { name: string; code: string[] };

/** Each exported function of a model with the functions its `Code:` comment names. */
const exportsOf = (model: string): Export[] =>
  [...model.matchAll(/(?:\/\*\*((?:(?!\*\/).)*)\*\/\n)?export const (\w+)/gsu)].map(
    ([, comment = "", name = ""]) => ({ name, code: codeIn(comment) }),
  );

const codeIn = (comment: string): string[] =>
  comment.includes("Code:") ? [...comment.matchAll(/`(\w+)`/gu)].map(([, name = ""]) => name) : [];

const declares = (source: string, name: string): boolean =>
  new RegExp(`^\\s*(?:export )?(?:(?:async )?function ${name}\\b|const ${name} = )`, "mu").test(
    source,
  );

/** The functions the model's `Code:` comments name that its sources do not declare. */
const missingIn = (model: string, source: string): string[] =>
  [...model.matchAll(/\/\*\*((?:(?!\*\/).)*)\*\//gsu)]
    .flatMap(([, comment = ""]) => codeIn(comment))
    .filter((name) => !declares(source, name));

/** Each `await` in a function at the top of a module or of its factory, as "function callee count". */
const awaitsIn = (source: string): string[] => {
  const counts = new Map<string, number>();
  let owner = "";
  for (const text of source.split("\n")) {
    if (/^\s*(?:\/\/|\/?\*)/u.test(text)) continue;
    const declared =
      /^(?: {2})?(?:export )?(?:(?:async )?function|const) (\w+)(?: = (?:async )?(?:<\w+>)?\(|\()/u.exec(
        text,
      );
    owner = declared?.[1] ?? owner;
    for (const [, callee = "(…)"] of text.matchAll(/\bawait\b(?:\s+(\w+))?/gu)) {
      const key = `${owner} ${callee}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts].map(([key, count]) => `${key} ${count}`);
};

/** The same of a model's head table. */
const awaitsListed = (model: string): string[] =>
  [...model.matchAll(/^\/\/ \| (\w+) +\| (\w+ \d+) +\| \S/gmu)].map(
    ([, name = "", awaited = ""]) => `${name} ${awaited}`,
  );

test("every model file is checked by `bun run models`", () => {
  const files = readdirSync(path.join(REPO_ROOT, "test/models"))
    .filter((name) => name.endsWith(".tla.ts"))
    .map((name) => `test/models/${name}`);
  expect(MODELS.map((model) => model.file).toSorted()).toEqual(files.toSorted());
});

for (const { file, sources, invariants } of MODELS) {
  test(`${file}: each step names a function the code still has`, () => {
    const model = read(file);
    const exported = exportsOf(model);
    expect(
      exported.filter(({ code }) => code.length === 0).map(({ name }) => name),
      "exports that are neither an invariant nor a step with a `Code:` comment",
    ).toEqual(invariants);
    expect(exported.length).toBeGreaterThan(invariants.length);
    expect(
      missingIn(model, sources.map(read).join("\n")),
      `functions gone from ${sources.join(", ")}: bring the model in line with the code`,
    ).toEqual([]);
  });

  test(`${file}: its table has every await of the functions its steps name`, () => {
    const model = read(file);
    const listed = awaitsListed(model);
    const names = new Set([
      ...exportsOf(model).flatMap(({ code }) => code),
      ...listed.map((row) => row.split(" ")[0]),
    ]);
    const awaits = sources.flatMap((source) => awaitsIn(read(source)));
    // How often each is there, not in which order: that is for the reader of the change.
    expect(
      listed.toSorted(),
      `an await came or went in ${sources.join(", ")}: give what comes after it a step of its own in ${file}, or say in the table why it needs none`,
    ).toEqual(awaits.filter((row) => names.has(row.split(" ")[0])).toSorted());
  });
}

test("CI finds every source file of the models in scripts/models.ts", () => {
  const command = /sources=\$\((grep [^\n]+) \|\| true\)/u.exec(read(".github/workflows/ci.yml"));
  const found = spawnSync("bash", ["-c", command?.[1] ?? "false"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: spawnHeavyTimeout(),
  });
  expect(found.stdout.trim().split("\n").toSorted()).toEqual(
    MODELS.flatMap(({ sources }) => sources).toSorted(),
  );
});

test("CI model checks matrix lists every model in scripts/models.ts", () => {
  const wf = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    jobs: { models: { strategy?: { matrix?: { model?: string[] } } } };
  };
  expect((wf.jobs.models.strategy?.matrix?.model ?? []).toSorted()).toEqual(
    MODELS.map(({ file }) => file).toSorted(),
  );
});

test("selectModels preserves registered model parts, invariants and bugs when given a single file", () => {
  const selected = selectModels(["test/models/worktree-trash.tla.ts"]);
  expect(selected).toHaveLength(1);
  expect(selected[0]).toBe(MODELS[0]);
  expect(selectModels([])).toBe(MODELS);
});

test("a renamed function is reported", () => {
  const model = "/** Code: `takeLock` */\nexport const lock = () => {};\n";
  expect(missingIn(model, "const takeLock = () => null;\n")).toEqual([]);
  expect(missingIn(model, "const claimLock = () => null; // was takeLock\n")).toEqual(["takeLock"]);
});

test("an await is counted for the function it is in", () => {
  const source = [
    "export const make = () => {",
    "  const read = async () => {",
    "    const inner = () => 1;",
    "    // no await here",
    "    if ((await ask(1)) && (await ask(2))) await tell(inner);",
    "  };",
    "  const ask = async <T>(of: T) => await of.answer;",
    "  const write = async (): Promise<void> => await tell();",
    "};",
  ].join("\n");
  expect(awaitsIn(source)).toEqual(["read ask 2", "read tell 1", "ask of 1", "write tell 1"]);
  expect(
    awaitsListed("// | read     | ask 2 | two steps |\n// | -------- | ----- | --- |\n"),
  ).toEqual(["read ask 2"]);
});

const COUNTER = `const STEP = "one" as "one" | "two";
let count = 0;
export const add = () => {
  if (count < 2) count += STEP === "one" ? 1 : 3;
};
export const small = () => count < 3;
`;

const run = async (source: string, bugs: Model["bugs"] = [], options = {}) => {
  const model = { file: "test/models/counter.tla.ts", sources: [], invariants: ["small"], bugs };
  return (await runModel(model, source, options)).join("\n");
};

test("a model whose invariants hold passes with its states counted", async () => {
  expect(await run(COUNTER)).toBe("ok   counter: 3 states, small hold");
});

test("every broken invariant is reported, each with its shortest trace", async () => {
  const text = await run(
    `${COUNTER.replace("count < 3;", "count < 2;")}export const none = () => count === 0;\n`,
  );
  expect(text).toContain("FAIL counter: none does not hold");
  expect(text).toContain("FAIL counter: small does not hold");
  expect(text).toContain("1. add\n         count = 1\n    2. add\n         count = 2");
});

test("a check that proves nothing fails", async () => {
  const cases = {
    "no invariant": COUNTER.replace(/export const small.*\n/u, ""),
    "no step": COUNTER.replace("if (count < 2)", "if (count > 2)"),
    "no state": "export const small = () => true;\n",
    skipped: `${COUNTER}export const set = (to: any) => {\n  count = to;\n};\n`,
    "does not load": `import { gone } from "./gone.ts";\n${COUNTER}export const g = () => gone();\n`,
    "invariant gone": COUNTER.replace("small", "little"),
  };
  const found = await Promise.all(
    Object.entries(cases).map(async ([name, source]) => ({ name, text: await run(source) })),
  );
  for (const { name, text } of found) expect(text, name).toStartWith("FAIL counter: ");
});

test("a search that does not end fails with the model's name", async () => {
  const endless = `let list: number[] = [];
export const push = (item: 0 | 1 | 2 | 3) => {
  list.push(item);
};
export const small = () => list.length >= 0;
`;
  expect(await run(endless, [], { limitMs: 4_000 })).toBe(
    "FAIL counter: the search did not end within 4 s",
  );
});

test("a known bug the model no longer finds fails", async () => {
  const bug = { name: "steps of three", set: { STEP: "two" }, breaks: ["small"] };
  expect(await run(COUNTER, [bug])).toContain("ok   counter: finds steps of three: small fails");
  expect(await run(COUNTER.replace("? 1 : 3", "? 1 : 1"), [bug])).toContain(
    "FAIL counter: the model cannot find steps of three: small holds",
  );
});

test("a model in parts is searched once for each, and one that fails is named", async () => {
  const parts = { constant: "STEP", values: ["one", "two"] };
  const model = { file: "counter.tla.ts", sources: [], invariants: ["small"], parts, bugs: [] };
  const lines = await runModel(model, COUNTER);
  expect(lines[0]).toBe("ok   counter (STEP: one): 3 states, small hold");
  expect(lines[1]).toStartWith("FAIL counter (STEP: two): small does not hold");
});

test("a constant the model does not have is an error", () => {
  expect(() => withConstants(COUNTER, { STEP: "three" })).toThrow("no constant STEP");
  expect(() => withConstants(COUNTER, { GONE: "two" })).toThrow("no constant GONE");
});
