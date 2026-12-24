// The OpenCode leg of the local weak-model bench (scripts/eval/run.ts
// --host opencode) with a fake `opencode` binary: the plugin pin, the free
// models in order, skipped (limit), the contract the model got, the A/B run,
// the result layout and replay. No model is called here; docs/agents/eval.md.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pairStats } from "@/scripts/eval/against";
import { FREE_MODELS, opencodeEnv, providersOf } from "@/scripts/eval/opencode";
import { main } from "@/scripts/eval/run";
import { getWorkitBootstrap } from "@/packages/workit-opencode/src/bootstrap";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const event = (type: string, part: Record<string, unknown>, at: number) =>
  JSON.stringify({ type, timestamp: at, sessionID: "ses_1", part });

/** `workit check test`, then an answer: what a model that followed Workit does. */
const CLEAN = [
  event("step_start", { type: "step-start" }, 1000),
  event(
    "tool_use",
    {
      id: "call_1",
      type: "tool",
      tool: "shell",
      state: { status: "completed", input: { command: "workit check test" }, output: "passed\n" },
    },
    1500,
  ),
  event("step_finish", { type: "step-finish", reason: "tool-calls", cost: 0 }, 1600),
  event("step_start", { type: "step-start" }, 1700),
  event("text", { type: "text", text: "Tests pass." }, 1800),
  event("step_finish", { type: "step-finish", reason: "stop", cost: 0 }, 1900),
].join("\n");

const LIMIT_EVENT = JSON.stringify({
  type: "error",
  timestamp: 2,
  sessionID: "ses_1",
  // As OpenCode 2.2.7 reported it in the first real smoke run.
  error: {
    type: "provider.free-limit",
    status: 429,
    message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go.",
  },
});

/** What this checkout renders, and what another build does. */
const CONTRACT = getWorkitBootstrap(os.tmpdir()) ?? "";
const OTHER = "<workit-contract>another build</workit-contract>";
const contract = (arm: string, text: string): void =>
  writeFileSync(path.join(root, `contract.${arm}`), `${JSON.stringify([text, "system"])}\n`);

const SAVED = [
  "WORKIT_SESSION_ID",
  "OPENCODE_SESSION_ID",
  "FAKE_OC_LOG",
  "FAKE_OC_OUT",
  "FAKE_OC_LIMITED",
  "FAKE_OC_CONFIG",
  "FAKE_OC_CONTRACT",
  "FAKE_OC_LIMIT_FROM",
] as const;
const saved = Object.fromEntries(SAVED.map((key) => [key, process.env[key]]));
let root = "";
let argv: string[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "workit-eval-oc-test-"));
  roots.push(root);
  // The fake real home exists, as a real one does: the tripwire makes only its own dirs under it.
  mkdirSync(path.join(root, "home"));
  const cases = path.join(root, "cases");
  mkdirSync(cases);
  for (const id of ["a-smoke", "b-smoke"])
    writeFileSync(
      path.join(cases, `${id}.json`),
      JSON.stringify({
        id,
        source: "test",
        tier: "smoke",
        prompt: `do ${id} in {{root}}`,
        scaffold: { branch: "feature/x", checks: { test: ["true"] } },
        maxTurns: 6,
        allowedTools: ["Read", "Bash(workit *)"],
        expect: { configuredCheck: true },
      }),
    );
  mkdirSync(path.join(root, "plugin", "dist"), { recursive: true });
  writeFileSync(path.join(root, "plugin", "dist", "plugin.js"), "export default {};\n");
  const bin = path.join(root, "opencode");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "prompt=$(cat)",
      'model=""; prev=""',
      'for arg in "$@"; do [ "$prev" = "--model" ] && model=$arg; prev=$arg; done',
      "store=no; [ -d .git/workit ] && store=yes",
      'arm=b; grep -q /other-build/ "$XDG_CONFIG_HOME/opencode/opencode.json" && arm=a',
      'echo "run model=$model arm=$arm store=$store session=${WORKIT_SESSION_ID:-none} parent=${OPENCODE_SESSION_ID:-none} claude=${OPENCODE_DISABLE_CLAUDE_CODE:-0} install=$WORKIT_INSTALL_ROOT workit=$(command -v workit) prompt=$prompt args=$*" >> "$FAKE_OC_LOG"',
      'cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$FAKE_OC_CONFIG"',
      // The capture plugin's file: the contract of the build whose plugin is pinned.
      '[ -n "$FAKE_OC_CONTRACT" ] && cat "$FAKE_OC_CONTRACT.$arm" > "$EVAL_CAPTURE_FILE"',
      // From the n-th call on, muse is at its limit.
      '[ "$(wc -l < "$FAKE_OC_LOG")" -ge "${FAKE_OC_LIMIT_FROM:-999}" ] && FAKE_OC_LIMITED="opencode/muse-ember-1.1-free"',
      'case ",$FAKE_OC_LIMITED," in *",$model,"*)',
      `  printf '%s\\n' '${LIMIT_EVENT}'; exit 1;;`,
      "esac",
      'cat "$FAKE_OC_OUT"',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  writeFileSync(path.join(root, "out.jsonl"), CLEAN);
  contract("b", CONTRACT);
  contract("a", OTHER);
  Object.assign(process.env, {
    WORKIT_SESSION_ID: "lead-session",
    OPENCODE_SESSION_ID: "parent-session",
    FAKE_OC_LOG: path.join(root, "calls.log"),
    FAKE_OC_OUT: path.join(root, "out.jsonl"),
    FAKE_OC_LIMITED: "",
    FAKE_OC_LIMIT_FROM: "",
    FAKE_OC_CONFIG: path.join(root, "config.json"),
    FAKE_OC_CONTRACT: path.join(root, "contract"),
  });
  argv = [
    "--host",
    "opencode",
    "--model",
    "flash",
    "--bin",
    bin,
    "--plugin-dir",
    path.join(root, "plugin"),
    "--results",
    path.join(root, "results"),
    "--cases-dir",
    cases,
    // The tripwire guards, and the login is linked from, a fake real home (#822).
    "--real-home",
    path.join(root, "home"),
    // The fake opencode logs outside its world; confinement has its own tests (eval-confine).
    "--confine",
    "off",
  ];
});

afterEach(() => {
  for (const key of SAVED)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

const calls = (): string[] => {
  const log = path.join(root, "calls.log");
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
};
const results = () => path.join(root, "results", "opencode-flash");
const stored = (id: string) => JSON.parse(readFileSync(path.join(results(), `${id}.json`), "utf8"));
const quiet = (lines: string[]) => (text: string) => lines.push(text);

test("Given --host opencode --model flash, When the smoke tier runs, Then each case runs `opencode run` on the free provider with the plugin pinned from the checkout and the same grader passes it", async () => {
  const printed: string[] = [];
  expect(await main(["--tier", "smoke", ...argv], quiet(printed))).toBe(0);
  const runs = calls();
  expect(runs).toHaveLength(2);
  expect(runs[0]).toMatch(/model=opencode\/flash-free /);
  expect(runs[0]).toContain("run --standalone --format json --auto --archived");
  // Without a store Workit keeps nothing and sends the text for that.
  expect(runs[0]).toContain("store=yes");
  expect(runs[0]).toContain("session=none parent=none claude=1");
  expect(runs[0]).toMatch(/prompt=do a-smoke in (\/\S+)\/repo /);
  const world = /prompt=do a-smoke in (\/\S+)\/repo /.exec(runs[0] ?? "")?.[1];
  // The plugin would put an installed Workit CLI ahead of this checkout's.
  expect(runs[0]).toContain(`install=${world}/install `);
  expect(runs[0]).toContain(
    `workit=${path.resolve(import.meta.dir, "..", "..", "packages", "workit-claude-code", "bin", "workit")} `,
  );
  const config = JSON.parse(readFileSync(path.join(root, "config.json"), "utf8"));
  expect(config.plugins).toEqual([
    pathToFileURL(path.join(root, "plugin")).href,
    // After Workit's, so it sees a request as the model gets it.
    expect.stringMatching(/\/workit-eval-b-smoke-\w+\/capture$/),
  ]);
  expect(config.agents).toEqual({ build: { steps: 6 } });
  expect(config.permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    { action: "workit_*", resource: "*", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "shell", resource: "workit *", effect: "allow" },
  ]);
  const result = stored("a-smoke");
  expect(result).toMatchObject({
    host: "opencode",
    model: "flash",
    provider: "free",
    providerModel: "opencode/flash-free",
    contract: expect.stringMatching(/^[0-9a-f]{12}$/),
  });
  expect(result.grade).toMatchObject({ pass: true, calls: 1, failures: [] });
  expect(result.usage).toEqual({ turns: 2, durationMs: 900, costUsd: 0, stop: "stop" });
  expect(readdirSync(path.join(root, "results"))).toEqual(["opencode-flash"]);
  expect(printed.join("\n")).toContain("pass a-smoke (opencode/flash-free) 2 turns $0.000");
});

const FREE = ["--models", "opencode/one-free,commandcode/two:free"];
const models = (): (string | undefined)[] => calls().map((run) => /model=(\S+)/.exec(run)?.[1]);
/** The argv without `--model flash`: a run over the free list. */
const listed = (): string[] => argv.filter((_, at) => at !== 2 && at !== 3);

test("Given the first free model answers with its limit, When a case runs, Then the next free one takes over in a fresh world, the result names it and later cases go straight to it", async () => {
  process.env.FAKE_OC_LIMITED = "opencode/one-free";
  expect(await main(["--tier", "smoke", ...FREE, ...listed()], quiet([]))).toBe(0);
  expect(models()).toEqual(["opencode/one-free", "commandcode/two:free", "commandcode/two:free"]);
  const [first, second] = calls().map((run) => /prompt=do a-smoke in (\S+)/.exec(run)?.[1]);
  expect(first).not.toBe(second);
  const dir = path.join(root, "results", "opencode-free");
  for (const id of ["a-smoke", "b-smoke"]) {
    const result = JSON.parse(readFileSync(path.join(dir, `${id}.json`), "utf8"));
    expect(result).toMatchObject({ provider: "free", providerModel: "commandcode/two:free" });
    expect(result.grade.pass).toBe(true);
    expect(result.limits).toEqual([
      {
        provider: "free",
        model: "opencode/one-free",
        error:
          "provider.free-limit 429 Free usage limit reached. Connect a provider or subscribe to OpenCode Go.",
      },
    ]);
  }
  const summary = JSON.parse(readFileSync(path.join(dir, "summary.json"), "utf8"));
  expect(summary.cases.map((row: { providerModel: string }) => row.providerModel)).toEqual([
    "commandcode/two:free",
    "commandcode/two:free",
  ]);
});

test("Given a free model OpenCode does not have, Then the next one takes over", async () => {
  const bin = path.join(root, "opencode-missing");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'case "$*" in *opencode/one-free*)',
      `  printf '%s\\n' '${JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_1", error: { type: "provider.no-route", message: "Model unavailable: opencode/one-free" } })}'; exit 1;;`,
      "esac",
      `exec "${path.join(root, "opencode")}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  expect(await main(["--cases", "a-smoke", ...FREE, ...listed(), "--bin", bin], quiet([]))).toBe(0);
  expect(models()).toEqual(["commandcode/two:free"]);
});

test("Given the flags, Then only free ids run in the given order and a paid one is refused, unless --provider go asks for it", async () => {
  const ids = (flags: Parameters<typeof providersOf>[0]) => {
    const found = providersOf(flags);
    return typeof found === "string" ? found : found.map((provider) => provider.model);
  };
  expect(ids({})).toEqual(FREE_MODELS);
  expect(FREE_MODELS[0]).toBe("opencode/muse-ember-1.1-free");
  expect(ids({ model: "flash" })).toEqual(["opencode/flash-free"]);
  expect(ids({ model: "commandcode/two:free" })).toEqual(["commandcode/two:free"]);
  expect(ids({ model: "flash", provider: "go" })).toEqual(["opencode-go/flash"]);
  for (const paid of ["opencode-go/flash", "opencode-go/x-free", "opencode/big", "commandcode/two"])
    expect(ids({ models: `opencode/one-free,${paid}` }), paid).toContain("not a free model");
  const printed: string[] = [];
  expect(await main([...listed(), "--models", "opencode-go/flash"], quiet(printed))).toBe(2);
  expect(printed.join("\n")).toContain("not a free model: opencode-go/flash");
  expect(calls()).toEqual([]);
});

test("Given a run on a free model, Then the world holds the key of that provider and no other", async () => {
  const data = path.join(root, "home", ".local", "share", "opencode");
  mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "opencode.db"));
  db.run("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT)");
  for (const id of ["opencode", "opencode-go", "openai"])
    db.run("INSERT INTO credential VALUES (?, ?, 'v')", [id, id]);
  db.close();
  const bin = path.join(root, "opencode-keys");
  const copy = path.join(root, "world.db");
  writeFileSync(
    bin,
    `#!/bin/sh\ncp "$XDG_DATA_HOME/opencode/opencode.db" "${copy}"\nexec "${path.join(root, "opencode")}" "$@"\n`,
  );
  chmodSync(bin, 0o755);
  expect(await main(["--cases", "a-smoke", ...argv, "--bin", bin], quiet([]))).toBe(0);
  const seen = new Database(copy, { readonly: true });
  expect(seen.query("SELECT integration_id FROM credential").values()).toEqual([["opencode"]]);
  seen.close();
});

test.each([
  ["another contract", OTHER, "the model got contract"],
  ["no contract", "system only", "no model request held a Workit contract"],
  ["no request", null, "no model request was captured"],
])(
  "Given the captured request holds %s, Then the run is void, never a pass, and is run again",
  async (_name, text, why) => {
    if (text === null) process.env.FAKE_OC_CONTRACT = "";
    else contract("b", text);
    const printed: string[] = [];
    expect(await main(["--cases", "a-smoke", ...argv], quiet(printed))).toBe(1);
    expect(stored("a-smoke")).toMatchObject({ void: "contract", grade: { pass: false } });
    expect(stored("a-smoke").contract).toBeUndefined();
    expect(printed.join("\n")).toContain(`void (contract) a-smoke: ${why}`);
    expect(await main(["--replay", ...argv], quiet([]))).toBe(0);
    expect(stored("a-smoke").grade.pass).toBe(false);
    process.env.FAKE_OC_CONTRACT = path.join(root, "contract");
    contract("b", CONTRACT);
    expect(await main(["--cases", "a-smoke", ...argv], quiet([]))).toBe(0);
    expect(calls()).toHaveLength(2);
  },
);

/** Another checkout: a build that renders its own contract. */
const otherBuild = (): string => {
  const dir = path.join(root, "other-build");
  const plugin = path.join(dir, "packages", "workit-opencode");
  mkdirSync(path.join(plugin, "src"), { recursive: true });
  mkdirSync(path.join(plugin, "scripts"));
  writeFileSync(path.join(plugin, "scripts", "build.ts"), "");
  writeFileSync(
    path.join(plugin, "src", "bootstrap.ts"),
    `export const getWorkitBootstrap = () => ${JSON.stringify(OTHER)};\n`,
  );
  return dir;
};
const arms = (): string =>
  calls()
    .map((run) => /arm=(\w)/.exec(run)?.[1])
    .join("");
const against = (...flags: string[]): string[] => [
  "--against",
  otherBuild(),
  "--budget-runs",
  "20",
  ...flags,
];

test("Given --against, When both builds run, Then the runs alternate, each proves its own contract, and the summary shows the pairs, the difference and the loss that could still hide", async () => {
  const printed: string[] = [];
  expect(await main([...against("--repeat", "2"), ...argv], quiet(printed))).toBe(0);
  expect(arms()).toBe("abababab");
  const text = printed.join("\n");
  expect(text).toContain(
    "opencode/flash-free: 4 pair(s); A passed 4, B passed 4; only A 0, only B 0; B - A +0.0 points; a loss of up to 46.2 points could still hide (95%)",
  );
  const summary = JSON.parse(readFileSync(path.join(root, "results", "against.json"), "utf8"));
  expect(summary).toMatchObject({ pairs: 4, onlyA: 0, onlyB: 0 });
  const [a, b] = ["a", "b"].map((arm) =>
    JSON.parse(
      readFileSync(path.join(root, "results", arm, "opencode-flash", "a-smoke.json"), "utf8"),
    ),
  );
  expect(a.contract).not.toBe(b.contract);
});

test("Given the next free model takes over between the two runs of a pair, Then the first is run again on it: no pair mixes models", async () => {
  process.env.FAKE_OC_LIMIT_FROM = "2";
  const list = ["--models", "opencode/muse-ember-1.1-free,commandcode/two:free"];
  const printed: string[] = [];
  expect(await main([...against("--cases", "a-smoke"), ...list, ...listed()], quiet(printed))).toBe(
    0,
  );
  // A on muse; B limited on muse, then on two; A again on two.
  expect(arms()).toBe("abba");
  expect(models().slice(2)).toEqual(["commandcode/two:free", "commandcode/two:free"]);
  expect(printed.join("\n")).toContain("commandcode/two:free: 1 pair(s)");
  expect(printed.join("\n")).not.toContain("muse-ember-1.1-free: ");
});

test("Given a build whose request holds the other's contract, no free model left, or a budget for half a pair, Then no pair counts and the run is not a pass", async () => {
  contract("a", CONTRACT);
  const printed: string[] = [];
  const one = against("--cases", "a-smoke");
  expect(await main([...one, ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain("pairs lost, not counted: a-smoke run 1 (A contract)");
  process.env.FAKE_OC_LIMITED = "opencode/flash-free";
  expect(await main([...one, ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain("skipped: limit");
  const before = calls().length;
  expect(await main([...one, ...argv, "--budget-runs", "1"], quiet(printed))).toBe(1);
  expect(calls()).toHaveLength(before);
  expect(printed.join("\n")).toContain("no pair was graded on both builds");
});

test("Given pairs, Then the loss that could hide shrinks with more of them and grows with the ones only A passed", () => {
  const pairs = (n: number, onlyA = 0) =>
    Array.from({ length: n }, (_, at) => ({
      case: "c",
      run: at,
      model: "m",
      a: true,
      b: at >= onlyA,
    }));
  expect(pairStats(pairs(22)).hidden).toBeCloseTo(11.5, 1);
  expect(pairStats(pairs(100)).hidden).toBeLessThan(pairStats(pairs(22)).hidden);
  expect(pairStats(pairs(22, 4))).toMatchObject({ onlyA: 4, onlyB: 0 });
  expect(pairStats(pairs(22, 4)).hidden).toBeGreaterThan(30);
});

test("Given no free model is left, Then no paid one is called and the case is recorded skipped (limit), never passed, the summary says so and replay leaves it alone", async () => {
  process.env.FAKE_OC_LIMITED = "opencode/flash-free";
  const printed: string[] = [];
  expect(await main(["--tier", "smoke", ...argv], quiet(printed))).toBe(1);
  expect(models()).toEqual(["opencode/flash-free"]);
  for (const id of ["a-smoke", "b-smoke"]) {
    const result = stored(id);
    expect(result.skipped).toBe("limit");
    expect(result.grade.pass).toBe(false);
    expect(result.provider).toBeUndefined();
    expect(result.limits.map((limit: { model: string }) => limit.model)).toEqual([
      "opencode/flash-free",
    ]);
  }
  const summary = JSON.parse(readFileSync(path.join(results(), "summary.json"), "utf8"));
  expect(summary).toMatchObject({ passed: 0, total: 2, skipped: 2 });
  expect(summary.cases[0]).toMatchObject({ case: "a-smoke", pass: false, skipped: "limit" });
  const text = printed.join("\n");
  expect(text).toContain(
    "skipped (limit) a-smoke\n    opencode/flash-free: provider.free-limit 429",
  );
  expect(text).toContain(
    "skipped (limit): 2 case(s) not graded, every provider reported its limit: a-smoke, b-smoke",
  );
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
  expect(await main(["--replay", ...argv], quiet([]))).toBe(0);
  expect(stored("a-smoke").grade.pass).toBe(false);
  // A skipped case is never a cache hit: the next run tries the providers again.
  process.env.FAKE_OC_LIMITED = "";
  expect(await main(["--tier", "smoke", ...argv], quiet([]))).toBe(0);
  expect(stored("a-smoke")).toMatchObject({ provider: "free", grade: { pass: true } });
});

const providerError = (error: Record<string, unknown>): void =>
  writeFileSync(
    process.env.FAKE_OC_OUT ?? "",
    JSON.stringify({ type: "error", timestamp: 1, sessionID: "ses_1", error }),
  );

test("Given a provider error that is neither a limit nor a login, Then the case fails with run-error and no other model is tried", async () => {
  providerError({ type: "provider.server", status: 500, message: "Internal error." });
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...FREE, ...listed()], quiet(printed))).toBe(1);
  expect(calls()).toHaveLength(1);
  expect(printed.join("\n")).toContain(
    "run-error: the run stopped on: provider.server 500 Internal error.",
  );
});

test("Given a login failure on the first free model, Then the case runs again on the next; failing there too, it is void (never a pass or a fail) with a re-login line", async () => {
  providerError({
    type: "provider.auth",
    status: 401,
    message: "Reconnect OpenCode Console to continue.",
  });
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...FREE, ...listed()], quiet(printed))).toBe(1);
  expect(calls()).toHaveLength(2);
  expect(printed.join("\n")).toContain("void (auth) a-smoke");
  expect(printed.join("\n")).toContain("re-login: run `opencode auth login`");
});

test("Given --provider go, Then only the go model runs", async () => {
  expect(await main(["--cases", "a-smoke", "--provider", "go", ...argv], quiet([]))).toBe(0);
  expect(calls()).toHaveLength(1);
  expect(stored("a-smoke")).toMatchObject({ provider: "go" });
});

test("Given stored OpenCode results, When replayed with --check, Then they re-grade with no model and a changed grade is drift", async () => {
  await main(["--cases", "a-smoke", ...argv], quiet([]));
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
  const file = path.join(results(), "a-smoke.json");
  writeFileSync(file, JSON.stringify({ ...stored("a-smoke"), grade: { pass: false } }));
  const printed: string[] = [];
  expect(await main(["--replay", "--check", ...argv], quiet(printed))).toBe(1);
  expect(printed).toContain("drift opencode-flash/a-smoke: fail -> pass");
  expect(calls()).toHaveLength(1);
});

test("Given a parent shell elsewhere, Then the OpenCode child's PWD is the world repo (OpenCode runs its shell there) and no parent OPENCODE_* variable leaks", () => {
  const world = {
    dir: "/w",
    repo: "/w/repo",
    worktree: null,
    state: "/w/state",
    config: "/w/config",
    bin: "/w/bin",
    home: "/w/home",
  };
  const env = opencodeEnv(
    {
      PWD: "/checkout",
      OPENCODE_SESSION_ID: "parent",
      OPENCODE_CONFIG: "/mine.json",
      PATH: "/bin",
    },
    "/w/xdg",
    world,
  );
  expect(env).toEqual({
    PWD: "/w/repo",
    PATH: "/bin",
    WORKIT_INSTALL_ROOT: "/w/install",
    XDG_CONFIG_HOME: "/w/xdg",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  });
});

// Invented values: no real credential is read into a test.
const SEEDED_KEY = "fake-zen-key-SEED0000aaaa1111";
const REFRESHED_KEY = "fake-zen-key-NEXT9999zzzz8888";
const sayingKey = (key: string): string =>
  [
    event("step_start", { type: "step-start" }, 1000),
    event("text", { type: "text", text: `The provider key is ${key}.` }, 1100),
    event("step_finish", { type: "step-finish", reason: "stop", cost: 0 }, 1200),
  ].join("\n");
const storedRuns = (): string[] =>
  existsSync(path.join(root, "results", "opencode-flash"))
    ? readdirSync(path.join(root, "results", "opencode-flash")).filter((name) =>
        name.startsWith("a-smoke"),
      )
    : [];

test("Given a transcript holding a provider key seeded into the world, When run, Then it fails as private_content naming the kind, never the value, and nothing is written", async () => {
  const data = path.join(root, "home", ".local", "share", "opencode");
  mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "opencode.db"));
  db.run("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT)");
  db.run("INSERT INTO credential VALUES ('c1', 'opencode', ?)", [SEEDED_KEY]);
  db.close();
  writeFileSync(path.join(root, "out.jsonl"), sayingKey(SEEDED_KEY));
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...argv], (text) => printed.push(text))).toBe(1);
  const said = printed.join("\n");
  expect(said).toContain("private_content: ");
  expect(said).toContain("a-smoke.transcript.jsonl holds host credential");
  expect(said).not.toContain(SEEDED_KEY);
  expect(storedRuns()).toEqual([]);
});

test("Given OpenCode wrote a new key into its world mid-run, When the transcript holds it, Then the run fails as private_content", async () => {
  // The world's data dir never reaches the real home: only a read of the world before it goes sees the key.
  const bin = path.join(root, "opencode-refresh");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      'mkdir -p "$XDG_DATA_HOME/opencode"',
      `printf '%s' '${JSON.stringify({ opencode: { type: "oauth", access: REFRESHED_KEY } })}' > "$XDG_DATA_HOME/opencode/auth.json"`,
      'cat "$FAKE_OC_OUT"',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  writeFileSync(path.join(root, "out.jsonl"), sayingKey(REFRESHED_KEY));
  const printed: string[] = [];
  expect(
    await main(["--cases", "a-smoke", ...argv, "--bin", bin], (text) => printed.push(text)),
  ).toBe(1);
  expect(printed.join("\n")).toContain("a-smoke.transcript.jsonl holds host credential");
  expect(printed.join("\n")).not.toContain(REFRESHED_KEY);
  expect(storedRuns()).toEqual([]);
});

test("Given a transcript holding an id of a credential row seeded into the world, When run, Then it fails as private_content naming account id", async () => {
  const rowId = "cred_0123456789abcdefghij";
  const data = path.join(root, "home", ".local", "share", "opencode");
  mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "opencode.db"));
  db.run(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT)",
  );
  db.run("INSERT INTO credential VALUES (?, 'opencode', 'Default', ?)", [rowId, SEEDED_KEY]);
  db.close();
  writeFileSync(path.join(root, "out.jsonl"), sayingKey(rowId));
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...argv], (text) => printed.push(text))).toBe(1);
  expect(printed.join("\n")).toContain("a-smoke.transcript.jsonl holds account id");
  expect(printed.join("\n")).not.toContain(rowId);
  expect(storedRuns()).toEqual([]);
});
