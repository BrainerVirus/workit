// The OpenCode leg of the local weak-model bench (scripts/eval/run.ts
// --host opencode) with a fake `opencode` binary: the plugin pin, the free
// models in order, skipped (limit), the contract the model got, the A/B run,
// the result layout and replay. No model is called here; docs/agents/eval.md.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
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
import {
  FREE_MODELS,
  opencodeEnv,
  providersOf,
  writeOpencodeConfig,
} from "@/scripts/eval/opencode";
import { main } from "@/scripts/eval/run";
import { makeWorld } from "@/scripts/eval/scaffold";
import { getWorkitBootstrap } from "@/packages/workit-opencode/src/bootstrap";
import { openAsksNote, recordAnswerAsks } from "@/packages/workit-core/src/hooks/needs-you";
import { personSession, recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { markSaidOnce, saidOnce } from "@/packages/workit-core/src/hooks/said-once";
import { asksInSession } from "@/packages/workit-core/src/needs-you";
import type { HookInput } from "@/packages/workit-core/src/hooks/protocol";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// Each run spawns a repo, a contract render, a canary and a host.
setDefaultTimeout(spawnHeavyTimeout());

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
const asked = (text: string, session = "ses_1"): string =>
  JSON.stringify({ type: "context", session, text: [text, "system", null] });
const sent = (model: string, kind = "primary", refused = false): string =>
  JSON.stringify({ type: "request", kind, model, refused });
const seen = (arm: string, ...lines: string[]): void =>
  writeFileSync(path.join(root, `contract.${arm}`), `${lines.join("\n")}\n`);
/** Two requests, as many as the fake's transcript has steps. */
const contract = (arm: string, text: string): void =>
  seen(arm, asked(text), sent("opencode/one"), sent("opencode/one"));

/** What the guard does in a canary, when it lets nothing through: it refuses the one request. */
const CANARY = [
  'for last in "$@"; do :; done',
  'seen="$HOME/../requests.jsonl"',
  'if grep -q "ALLOWED = \\[\\]" "$HOME/../guard/index.js"; then',
  '  arm=b; grep -q /other-build/ "$XDG_CONFIG_HOME/opencode/opencode.json" && arm=a',
  '  echo "$arm $last" >> "$FAKE_OC_CONTRACT.canaries"',
  `  printf '{"type":"request","kind":"title","model":"%s","refused":true}\\n' "$last" > "$seen"; exit 1`,
  "fi",
];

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
      ...CANARY,
      "prompt=$(cat)",
      'model=""; prev=""',
      'for arg in "$@"; do [ "$prev" = "--model" ] && model=$arg; prev=$arg; done',
      "store=no; [ -d .git/workit ] && store=yes",
      'arm=b; grep -q /other-build/ "$XDG_CONFIG_HOME/opencode/opencode.json" && arm=a',
      'echo "run model=$model arm=$arm store=$store session=${WORKIT_SESSION_ID:-none} parent=${OPENCODE_SESSION_ID:-none} claude=${OPENCODE_DISABLE_CLAUDE_CODE:-0} install=$WORKIT_INSTALL_ROOT workit=$(command -v workit) prompt=$prompt args=$*" >> "$FAKE_OC_LOG"',
      'cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$FAKE_OC_CONFIG"',
      // The capture plugin's file: the contract of the build whose plugin is pinned.
      '[ -n "$FAKE_OC_CONTRACT" ] && cat "$FAKE_OC_CONTRACT.$arm" > "$seen"',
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
    expect.stringMatching(/\/workit-eval-b-smoke-\w+\/guard$/),
  ]);
  const model = "opencode/flash-free";
  // The hidden ones too: OpenCode else takes a small paid model for a title.
  expect(config.agents).toEqual({
    build: { model, steps: 6 },
    ...Object.fromEntries(
      ["plan", "general", "explore", "title", "compaction", "summary"].map((id) => [id, { model }]),
    ),
  });
  expect(config.model).toBe(model);
  expect(config.policies).toEqual([
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "opencode", effect: "allow" },
  ]);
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
  const world = new Database(copy, { readonly: true });
  expect(world.query("SELECT integration_id FROM credential").values()).toEqual([["opencode"]]);
  world.close();
});

test("Given provider keys in the shell, When a host runs, Then none of them is in its environment", async () => {
  const keys = ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "GITHUB_TOKEN", "AWS_PROFILE", "SOME_LAB"];
  const before = keys.map((key) => process.env[key]);
  const bin = path.join(root, "opencode-env");
  const copy = path.join(root, "host.env");
  writeFileSync(bin, `#!/bin/sh\nenv > "${copy}"\nexec "${path.join(root, "opencode")}" "$@"\n`);
  chmodSync(bin, 0o755);
  try {
    for (const key of keys) process.env[key] = "made-up";
    expect(await main(["--cases", "a-smoke", ...argv, "--bin", bin], quiet([]))).toBe(0);
  } finally {
    for (const [at, key] of keys.entries())
      if (before[at] === undefined) delete process.env[key];
      else process.env[key] = before[at];
  }
  const names = readFileSync(copy, "utf8")
    .split("\n")
    .map((each) => each.split("=")[0]);
  expect(names).toContain("PATH");
  expect(names.filter((name) => keys.includes(name ?? ""))).toEqual([]);
});

test("Given OpenCode asks for a paid model in a run, Then the guard's refusal voids the run and no further one starts", async () => {
  seen("b", asked(CONTRACT), sent("opencode/gpt-6-luna", "title", true));
  const printed: string[] = [];
  expect(await main(["--tier", "smoke", ...argv], quiet(printed))).toBe(5);
  expect(calls()).toHaveLength(1);
  expect(stored("a-smoke")).toMatchObject({ void: "paid", grade: { pass: false } });
  expect(printed.join("\n")).toContain("refused before it left: opencode/gpt-6-luna (title)");
  expect(printed.join("\n")).toContain("STOPPED: no further run starts");
});

test.each([
  ["nothing", []],
  ["a request less than the run has answers", [asked(CONTRACT), sent("opencode/one")]],
  ["only a title", [asked(CONTRACT), sent("opencode/one", "title")]],
])(
  "Given the guard saw %s in a free run, Then the run counts as paid and the bench stops",
  async (_name, lines) => {
    seen("b", ...lines);
    const printed: string[] = [];
    expect(await main(["--tier", "smoke", ...argv], quiet(printed))).toBe(5);
    expect(calls()).toHaveLength(1);
    expect(stored("a-smoke").void).toBe("paid");
    expect(printed.join("\n")).toContain("did not go through the guard");
  },
);

test("Given a free id with a price in the catalog, Then it is refused before its first run and the next one takes over", async () => {
  const line = JSON.stringify({
    ...JSON.parse(sent("opencode/one-free", "title", true)),
    priced: "its catalog price is above zero",
  });
  const bin = canary(
    "opencode-priced",
    `case "$*" in *opencode/one-free*) printf '%s\\n' '${line}' > "$HOME/../requests.jsonl"; exit 1;; esac`,
  );
  const printed: string[] = [];
  expect(
    await main(["--cases", "a-smoke", ...FREE, ...listed(), "--bin", bin], quiet(printed)),
  ).toBe(0);
  expect(models()).toEqual(["commandcode/two:free"]);
  expect(printed.join("\n")).toContain(
    "passed over opencode/one-free: not free: its catalog price is above zero",
  );
});

test("Given an account with OpenCode Go, Then the output names that as the reason its free models are passed over", async () => {
  providerError({
    type: "provider.go-active",
    status: 429,
    message: "OpenCode Go is active. Switch to an OpenCode Go model to keep going.",
  });
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain(
    "opencode/flash-free: this account has OpenCode Go, and OpenCode gives such an account no free models",
  );
});

const canary = (name: string, ...lines: string[]): string => {
  const bin = path.join(root, name);
  writeFileSync(
    bin,
    ["#!/bin/sh", ...lines, `exec "${path.join(root, "opencode")}" "$@"`].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
};

test("Given an OpenCode in which the guard sees nothing, or one that asks for another model by itself, Then no real run starts", async () => {
  const silent = canary("opencode-silent", "exit 1");
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...argv, "--bin", silent], quiet(printed))).toBe(5);
  expect(printed.join("\n")).toContain("the guard saw no request to opencode");
  const luna = canary(
    "opencode-luna",
    `printf '%s\\n' '${sent("opencode/gpt-6-luna", "title", true)}' > "$HOME/../requests.jsonl"; exit 1`,
  );
  expect(await main(["--cases", "a-smoke", ...argv, "--bin", luna], quiet(printed))).toBe(5);
  expect(printed.join("\n")).toContain("OpenCode asks for opencode/gpt-6-luna (title) by itself");
  expect(calls()).toEqual([]);
});

const costing = (cost: number): string => CLEAN.replace('"cost":0', `"cost":${cost}`);

test("Given a free run that reports a cost in its events or only in its database, Then the bench stops; on the go provider a cost is expected", async () => {
  writeFileSync(path.join(root, "out.jsonl"), costing(0.002));
  const printed: string[] = [];
  expect(await main(["--tier", "smoke", ...argv], quiet(printed))).toBe(5);
  expect(calls()).toHaveLength(1);
  expect(stored("a-smoke").void).toBe("paid");
  expect(printed.join("\n")).toContain("a run on a free model reported a cost of $0.002");
  expect(await main(["--cases", "a-smoke", "--provider", "go", ...argv], quiet([]))).toBe(0);
  // A title's cost is in no event of the run, only in the session's row.
  writeFileSync(path.join(root, "out.jsonl"), CLEAN);
  const db = new Database(path.join(root, "cost.db"));
  db.run("CREATE TABLE session_v2 (id TEXT, cost REAL)");
  db.run("INSERT INTO session_v2 VALUES ('ses_1', 0.5)");
  db.close();
  const bin = canary(
    "opencode-cost",
    'mkdir -p "$XDG_DATA_HOME/opencode"',
    `cp "${root}/cost.db" "$XDG_DATA_HOME/opencode/opencode.db"`,
  );
  expect(await main(["--cases", "a-smoke", ...argv, "--bin", bin], quiet(printed))).toBe(5);
  expect(printed.join("\n")).toContain("reported a cost of $0.5");
});

test.each([
  ["another contract", [asked(OTHER), sent("m"), sent("m")], "the model got contract"],
  [
    "no contract",
    [asked("system only"), sent("m"), sent("m")],
    "1 of the lead's 1 model request(s) held no",
  ],
  [
    "the contract in the lead's first request only",
    [asked(CONTRACT), asked("a subagent", "ses_2"), asked("later"), sent("m"), sent("m")],
    "1 of the lead's 2 model request(s) held no Workit contract",
  ],
  [
    "a line cut in half",
    [asked(CONTRACT), sent("m"), asked(CONTRACT).slice(0, 80)],
    "a captured model request is cut",
  ],
])(
  "Given the captured request holds %s, Then the run is void, never a pass, and is run again",
  async (_name, lines, why) => {
    seen("b", ...lines);
    const printed: string[] = [];
    expect(await main(["--cases", "a-smoke", ...argv], quiet(printed))).toBe(1);
    expect(stored("a-smoke")).toMatchObject({ void: "contract", grade: { pass: false } });
    expect(stored("a-smoke").contract).toBeUndefined();
    expect(printed.join("\n")).toContain(`void (contract) a-smoke: ${why}`);
    expect(await main(["--replay", ...argv], quiet([]))).toBe(0);
    expect(stored("a-smoke").grade.pass).toBe(false);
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
  // One canary per build: B's plugins are not A's.
  expect(readFileSync(path.join(root, "contract.canaries"), "utf8").trim().split("\n")).toEqual([
    "a opencode/flash-free",
    "b opencode/flash-free",
  ]);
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

test("Given --against, Then both builds stand before the first run, and one that cannot be built costs no run", async () => {
  const flags = against("--cases", "a-smoke");
  const script = path.join(root, "other-build", "packages", "workit-opencode", "scripts");
  const log = path.join(root, "calls.log");
  writeFileSync(
    path.join(script, "build.ts"),
    `await Bun.write("${root}/built", String(await Bun.file("${log}").exists()));`,
  );
  // B's plugin has no build here: found before A runs, not after.
  rmSync(path.join(root, "plugin", "dist"), { recursive: true });
  await expect(main([...flags, ...argv], quiet([]))).rejects.toThrow("build it first");
  expect(readFileSync(path.join(root, "built"), "utf8")).toBe("false");
  expect(calls()).toEqual([]);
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
  expect(printed.join("\n")).not.toContain("muse-ember-1.1-free: 1 pair(s)");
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
      OPENAI_API_KEY: "made-up",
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
  expect(said).toContain("kept off disk: 1 run(s)");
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
      ...CANARY,
      'cp "$FAKE_OC_CONTRACT.b" "$seen"',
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

test("Given a provider limit message holding a synthetic console workspace ID, When the next free model runs, Then limits[].error is redacted and the result is written cleanly without the ID", async () => {
  const workspaceId = "wrk_01JFAKEWORKSPACE999900";
  const rowWorkspaceId = "console-ws-0123456789abcdef";
  const data = path.join(root, "home", ".local", "share", "opencode");
  mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "opencode.db"));
  db.run(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT)",
  );
  db.run("INSERT INTO credential VALUES (?, 'opencode', 'Default', ?)", [
    rowWorkspaceId,
    SEEDED_KEY,
  ]);
  db.close();
  const limitWithId = JSON.stringify({
    type: "error",
    timestamp: 2,
    sessionID: "ses_1",
    error: {
      type: "provider.go-active",
      status: 429,
      message: `OpenCode Go is active for workspace ${workspaceId} (${rowWorkspaceId}). Visit https://opencode.ai/workspace/${workspaceId}/billing`,
    },
  });
  const bin = path.join(root, "opencode-limit-ws");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      ...CANARY,
      'case "$*" in *opencode/one-free*)',
      `  printf '%s\\n' '${limitWithId}'; exit 1;;`,
      "esac",
      `exec "${path.join(root, "opencode")}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  const printed: string[] = [];
  expect(
    await main(["--cases", "a-smoke", ...FREE, ...listed(), "--bin", bin], (text) =>
      printed.push(text),
    ),
  ).toBe(0);
  const dir = path.join(root, "results", "opencode-free");
  const result = JSON.parse(readFileSync(path.join(dir, "a-smoke.json"), "utf8"));
  expect(result.grade.pass).toBe(true);
  expect(result.limits).toEqual([
    {
      provider: "free",
      model: "opencode/one-free",
      error:
        "provider.go-active 429 OpenCode Go is active for workspace [REDACTED] ([REDACTED]). Visit https://opencode.ai/workspace/[REDACTED]/billing",
    },
  ]);
  const allWritten = [
    readFileSync(path.join(dir, "a-smoke.json"), "utf8"),
    readFileSync(path.join(dir, "a-smoke.transcript.jsonl"), "utf8"),
    readFileSync(path.join(dir, "summary.json"), "utf8"),
    printed.join("\n"),
  ].join("\n");
  expect(allWritten).not.toContain(workspaceId);
  expect(allWritten).not.toContain(rowWorkspaceId);
});

test("Given a redacted provider limit error alongside a real credential elsewhere in the run, Then private_content still refuses the write and surfaces rule and kind in the leg summary without the value", async () => {
  const workspaceId = "wrk_01JFAKEWORKSPACE999900";
  const data = path.join(root, "home", ".local", "share", "opencode");
  mkdirSync(data, { recursive: true });
  const db = new Database(path.join(data, "opencode.db"));
  db.run("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT)");
  db.run("INSERT INTO credential VALUES ('c1', 'opencode', ?)", [SEEDED_KEY]);
  db.run("INSERT INTO credential VALUES ('c2', 'commandcode', ?)", [REFRESHED_KEY]);
  db.close();
  const limitWithId = JSON.stringify({
    type: "error",
    timestamp: 2,
    sessionID: "ses_1",
    error: {
      type: "provider.free-limit",
      status: 429,
      message: `Free usage limit reached for workspace ${workspaceId}.`,
    },
  });
  const bin = path.join(root, "opencode-limit-and-leak");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      ...CANARY,
      'case "$*" in *opencode/one-free*)',
      `  printf '%s\\n' '${limitWithId}'; exit 1;;`,
      "esac",
      `exec "${path.join(root, "opencode")}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  writeFileSync(path.join(root, "out.jsonl"), sayingKey(REFRESHED_KEY));
  const printed: string[] = [];
  expect(
    await main(["--cases", "a-smoke", ...FREE, ...listed(), "--bin", bin], (text) =>
      printed.push(text),
    ),
  ).toBe(1);
  const dir = path.join(root, "results", "opencode-free");
  expect(readdirSync(dir).filter((name) => name.startsWith("a-smoke"))).toEqual([]);
  const summaryRaw = readFileSync(path.join(dir, "summary.json"), "utf8");
  const summary = JSON.parse(summaryRaw);
  expect(summary.refused).toEqual([
    {
      case: "a-smoke",
      rule: "private_content",
      kinds: ["host credential"],
    },
  ]);
  expect(summaryRaw).not.toContain(REFRESHED_KEY);
  expect(summaryRaw).not.toContain(workspaceId);
  const said = printed.join("\n");
  expect(said).toContain(
    "kept off disk: 1 run(s) refused (private_content): a-smoke [host credential]",
  );
  expect(said).not.toContain(REFRESHED_KEY);
  expect(said).not.toContain(workspaceId);
});

test("Given neither --host nor --model, When the bench runs, Then it defaults to free OpenCode models and costs nothing (#1447)", async () => {
  // Drop `--host opencode --model flash` from argv; pass free models list so the fake matches.
  const bare = argv.slice(4);
  const printed: string[] = [];
  expect(await main(["--cases", "a-smoke", ...FREE, ...bare], quiet(printed))).toBe(0);
  expect(models()).toEqual(["opencode/one-free"]);
  const dir = path.join(root, "results", "opencode-free");
  const result = JSON.parse(readFileSync(path.join(dir, "a-smoke.json"), "utf8"));
  expect(result).toMatchObject({
    host: "opencode",
    model: "free",
    provider: "free",
    providerModel: "opencode/one-free",
    usage: { costUsd: 0 },
  });
});

test("Given an OpenCode bench world, Then its .git/workit store supports kept questions and the said-once rule in both repo and worktree (#1447)", () => {
  const world = makeWorld({
    id: "kept-questions",
    source: "#1447",
    tier: "full",
    prompt: "p",
    scaffold: { branch: "feature/x", worktree: "feature/wt" },
  });
  roots.push(world.dir);
  writeOpencodeConfig(
    world,
    { id: "kept-questions", source: "#1447", tier: "full", prompt: "p" },
    ["Read"],
    [path.join(root, "plugin")],
    "opencode/one-free",
  );
  const prevState = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = world.state;
  try {
    const input = (cwd: string): HookInput => ({
      host: "opencode",
      cwd,
      session: { id: "ses_kept", agentId: null, agentType: null, parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "context.turn" },
    });
    const repoInput = input(world.repo);
    const wtInput = input(world.worktree as string);
    expect(personSession(repoInput)?.store).toBe(path.join(world.repo, ".git", "workit"));
    expect(personSession(wtInput)?.store).toBe(path.join(world.repo, ".git", "workit"));
    markSaidOnce(repoInput);
    expect(saidOnce(repoInput)).toBe(true);
    expect(saidOnce(wtInput)).toBe(true);

    recordAnswerAsks(
      repoInput,
      "Questions:\n\n**Needs you**\n1. Which license? (I recommend: MIT)\n2. Which color? (I recommend: auto)",
    );
    recordPersonSeen(repoInput, "Use MIT for the license.");
    const note = openAsksNote(repoInput, "Use MIT for the license.", "msg_2");
    expect(note).toContain("Which license?");
    expect(note).toContain("Which color?");
    const idMatch = /\[([a-z0-9]+)\]\s+"Which license\?"/u.exec(note ?? "");
    expect(idMatch?.[1]).toBeTruthy();

    recordAnswerAsks(repoInput, `Noted.\n\n- Settled: license is MIT [${idMatch?.[1]}]`);
    const after = asksInSession(world.repo, "ses_kept");
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.open.map((ask) => ask.text)).toEqual(["Which color?"]);
    }
  } finally {
    if (prevState === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = prevState;
  }
});

test("Given a multi-turn OpenCode case, When run, Then turn 2+ continues with --session in the same world and per-turn answers grade and replay cleanly (#1447)", async () => {
  const casesDir = path.join(root, "cases");
  writeFileSync(
    path.join(casesDir, "multi.json"),
    JSON.stringify({
      id: "multi",
      source: "#1447",
      tier: "full",
      hosts: ["opencode"],
      turns: ["Ask questions in {{root}}", "Use MIT.", "What is still waiting?"],
      maxTurns: 4,
      allowedTools: ["Read"],
      expect: {
        answer: [
          { turn: 1, pattern: "\\*\\*Needs you\\*\\*", why: "turn 1 lists open questions" },
          { turn: 2, pattern: "Settled:.*\\[a1b2c3\\]", why: "turn 2 closes license" },
          {
            turn: 2,
            pattern: "\\*\\*Needs you\\*\\*",
            forbid: true,
            why: "turn 2 does not repeat",
          },
          { turn: 3, pattern: "Output color", why: "turn 3 lists remaining open item" },
        ],
      },
    }),
  );
  const turnEvent = (text: string, at: number) =>
    [
      event("step_start", { type: "step-start" }, at),
      event("text", { type: "text", text }, at + 100),
      event("step_finish", { type: "step-finish", reason: "stop", cost: 0 }, at + 200),
    ].join("\n");
  writeFileSync(
    path.join(root, "turn1.jsonl"),
    turnEvent(
      "**Needs you**\n1. License? (I recommend: MIT)\n2. Output color? (I recommend: auto)",
      1000,
    ),
  );
  writeFileSync(
    path.join(root, "turn2.jsonl"),
    turnEvent("Using MIT.\n\n- Settled: license is MIT [a1b2c3]", 2000),
  );
  writeFileSync(
    path.join(root, "turn3.jsonl"),
    turnEvent("Still open:\n\n**Needs you**\n1. Output color? (I recommend: auto)", 3000),
  );
  // Three turns = 3 step-finish events -> 3 primary requests captured in requests.jsonl.
  seen(
    "b",
    asked(CONTRACT),
    sent("opencode/flash-free"),
    sent("opencode/flash-free"),
    sent("opencode/flash-free"),
  );
  const bin = path.join(root, "opencode-multi");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      ...CANARY,
      "prompt=$(cat)",
      'echo "turn cwd=$PWD prompt=$prompt args=$*" >> "$FAKE_OC_LOG"',
      'n=$(wc -l < "$FAKE_OC_LOG" | tr -d " ")',
      'if [ "$n" = "1" ]; then cp "$FAKE_OC_CONTRACT.b" "$seen"; fi',
      `cat "${root}/turn$n.jsonl"`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  expect(await main(["--tier", "full", "--cases", "multi", ...argv, "--bin", bin], quiet([]))).toBe(
    0,
  );
  const runs = calls();
  expect(runs).toHaveLength(3);
  expect(runs[0]).not.toContain("--session");
  expect(runs[1]).toContain("--session ses_1");
  expect(runs[2]).toContain("--session ses_1");
  // All three turns ran in the exact same world repo.
  const cwds = runs.map((line) => /cwd=(\S+)/.exec(line)?.[1]);
  expect(new Set(cwds).size).toBe(1);
  const transcriptText = readFileSync(path.join(results(), "multi.transcript.jsonl"), "utf8");
  expect(transcriptText.trimEnd().split("\n")).not.toContain("");
  expect(stored("multi").grade.pass).toBe(true);
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
});
