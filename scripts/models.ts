#!/usr/bin/env bun
// Model checks Workit's own concurrent protocols with TLA-ts (npm `tla`):
// every order of the steps in test/models/*.tla.ts, and a crash after any.
//
//   bun run models                 check every model, and that it finds its known bugs
//   bun run models --alone         also check that each bug marked so breaks nothing else (minutes)
//   bun run models --trace         print the known bugs' traces state by state
//   bun run models <file.tla.ts>…  check other model files
//
// A model that loads nothing, skips a function, explores nothing or does not
// end fails: `tla` itself exits 0 for the first ones.
// docs/agents/testing.md says how to change one.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, compile, formatValue, parseConfig } from "tla";

const REPO = path.resolve(import.meta.dir, "..");

type Bug = {
  name: string;
  /** The model's constants that put the bug in. */
  set: Record<string, string>;
  /** The invariants that must fail then. */
  breaks: string[];
  /** No other invariant fails then, so this one is needed (`--alone`). */
  alone?: true;
};

/** `sources`: the code the model copies. CI reads these paths from here, one quoted path a line. */
export type Model = { file: string; sources: string[]; invariants: string[]; bugs: Bug[] };

export const MODELS: readonly Model[] = [
  {
    file: "test/models/worktree-trash.tla.ts",
    sources: [
      "packages/workit-core/src/core/cleanup.ts",
      "packages/workit-core/src/core/store-lock.ts",
      "packages/workit-core/src/fanout-worktree.ts",
    ],
    invariants: [
      "oneCleanup",
      "oneAtWork",
      "trashIsListed",
      "commitIsKept",
      "onlyDueGoes",
      "restoredIsWhole",
    ],
    bugs: [
      {
        name: "git's two-step worktree lock and no claim (#1272)",
        set: { CLAIMS: "no cleanup", LOCK: "two steps" },
        breaks: ["oneCleanup"],
      },
      {
        name: "two cleanups take over the claim of a dead one",
        set: { TAKE_OVER: "whoever saw it" },
        breaks: ["commitIsKept"],
      },
      {
        name: "a restore without a claim beside a purge and a cleanup (#1275)",
        set: { CLAIMS: "no restore" },
        breaks: ["oneAtWork", "restoredIsWhole", "commitIsKept"],
      },
      {
        name: "a branch deleted without a backup",
        set: { BACKUP: "never" },
        breaks: ["commitIsKept"],
        alone: true,
      },
      {
        name: "a backup purged before its days are over",
        set: { BACKUP_KEPT: "until any purge" },
        breaks: ["commitIsKept"],
        alone: true,
      },
      {
        name: "a purge that reads only the age",
        set: { PURGE_READS: "only the age" },
        breaks: ["onlyDueGoes"],
        alone: true,
      },
      {
        name: "a restore that unlocks before it moves",
        set: { RESTORE_UNLOCKS: "first" },
        breaks: ["trashIsListed"],
      },
      {
        name: "a restore of what a dead purge left",
        set: { RESTORE_READS: "nothing" },
        breaks: ["restoredIsWhole"],
      },
    ],
  },
  {
    file: "test/models/launch-binding.tla.ts",
    sources: [
      "packages/workit-opencode/src/v2/lifecycle.ts",
      "packages/workit-opencode/src/v2/launch-match.ts",
      "packages/workit-opencode/src/v2/child-identity.ts",
      "packages/workit-core/src/core/task-engine.ts",
      "packages/workit-core/src/core/workers.ts",
    ],
    invariants: [
      "oneRunner",
      "ownChild",
      "judgeStaysJudge",
      "failedLetsGo",
      "endedIsStopped",
      "cancelledLetsGo",
      "lapsedLetsGo",
      "openHolds",
    ],
    bugs: [
      {
        name: "a late start that looks for no other holder (#1270)",
        set: { LATE_START: "none" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a created child bound to the first launch that fits (#1281)",
        set: { CREATED: "the first fit" },
        breaks: ["ownChild"],
        alone: true,
      },
      {
        name: "a child of an unknown agent continued as an implementer",
        set: { UNKNOWN_AGENT: "adopted" },
        breaks: ["judgeStaysJudge"],
        alone: true,
      },
      {
        name: "a failed launch that keeps its hold",
        set: { FAILED: "keeps the hold" },
        breaks: ["failedLetsGo"],
        alone: true,
      },
      {
        name: "a failed continuation that leaves its worker running",
        set: { FAILED_CONTINUATION: "stays running" },
        breaks: ["endedIsStopped"],
        alone: true,
      },
      {
        name: "an ended child whose worker stays running",
        set: { END: "is missed" },
        breaks: ["endedIsStopped"],
        alone: true,
      },
      {
        name: "a cancel that does nothing",
        set: { CANCEL: "does nothing" },
        breaks: ["cancelledLetsGo"],
        alone: true,
      },
      {
        name: "a hold that never expires",
        set: { EXPIRY: "is ignored" },
        breaks: ["lapsedLetsGo"],
        alone: true,
      },
      {
        name: "a reload that drops the launch line",
        set: { RELOAD: "drops the line" },
        breaks: ["openHolds"],
        alone: true,
      },
    ],
  },
];

type Step = { call: string; changed: string[] };
type Violation = { invariant: string; trace: Step[] };
export type Outcome = {
  invariants: string[];
  states: number;
  /** Every checked invariant that fails, each by the shortest way there. */
  violations: Violation[];
};

/** The model with its constants set, each of which it must declare with that value in its type. */
export function withConstants(source: string, set: Record<string, string>): string {
  let out = source;
  for (const [name, value] of Object.entries(set)) {
    const declared = new RegExp(`^(const ${name} = )"[^"]*"( as [^;]+;)$`, "mu");
    if (!declared.exec(out)?.[2].includes(`"${value}"`))
      throw new Error(`the model has no constant ${name} that can be "${value}"`);
    out = out.replace(declared, `$1"${value}"$2`);
  }
  return out;
}

/**
 * Every order of the model's steps; throws when that proves nothing. `only`
 * checks these invariants. One that fails is left out and the search repeated,
 * so that every one that fails is found.
 */
export async function explore(
  source: string,
  fileName: string,
  only?: readonly string[],
): Promise<Outcome> {
  const spec = await compile({ source, fileName });
  // What TLA-ts skips or narrows; its types leave the field out, so a new version may drop it.
  const { notes } = spec as { notes?: unknown };
  if (!Array.isArray(notes)) throw new Error("this TLA-ts version does not say what it skips");
  if (notes.length > 0) throw new Error(`TLA-ts left something out:\n${notes.join("\n")}`);
  const config = parseConfig(spec.config);
  const invariants = [...config.invariants];
  if (invariants.length === 0) throw new Error("the model has no invariant");
  const lost = (only ?? []).filter((invariant) => !invariants.includes(invariant));
  if (lost.length > 0) throw new Error(`the model has no invariant ${lost.join(", ")}`);
  config.invariants = [...(only ?? invariants)];
  const violations: Violation[] = [];
  for (;;) {
    const printed: string[] = [];
    const result = await check({ ...spec, config, onPrint: (line) => void printed.push(line) });
    const states = result.distinctStates;
    if (result.status === "invariant-violation" && result.violation) {
      const { name, trace } = result.violation;
      violations.push({ invariant: name, trace: stepsOf(trace) });
      config.invariants = config.invariants.filter((invariant) => invariant !== name);
      if (config.invariants.length === 0) return { invariants, states, violations };
      continue;
    }
    if (result.status !== "success" || result.queuedStates > 0)
      throw new Error(`the check stopped: ${result.status}\n${printed.slice(-20).join("\n")}`);
    // One state is the start alone: no step ever ran.
    if (states < 2) throw new Error(`the check explored ${states} states: no step ran`);
    return { invariants, states, violations };
  }
}

type Trace = NonNullable<Awaited<ReturnType<typeof check>>["violation"]>["trace"];

/** The trace as calls, each with the variables it changed. */
const stepsOf = (trace: Trace): Step[] => {
  let before: Record<string, string> = {};
  return trace.map(({ label, state }) => {
    const now = Object.fromEntries(
      Object.entries(state).map(([name, value]) => [name, formatValue(value)]),
    );
    const changed = Object.keys(now)
      .filter((name) => now[name] !== before[name])
      .map((name) => `${name} = ${now[name]}`);
    before = now;
    return { call: label?.replace(/ line \d.*$/su, "") ?? "start", changed };
  });
};

/** A search longer than this is taken not to end; the slowest takes a third of it on a busy laptop. */
const LIMIT_MS = 90_000;
/** Searches at once: each takes a core and up to 1 GB. */
const PARALLEL = Math.min(4, os.availableParallelism());
let running = 0;
const queue: (() => void)[] = [];

/**
 * `explore` in a process of its own: a search never yields, so only a kill
 * ends one that grows without bound.
 */
async function exploreWithin(
  limitMs: number,
  ...job: Parameters<typeof explore>
): Promise<Outcome> {
  if (running >= PARALLEL) await new Promise<void>((resolve) => queue.push(resolve));
  running += 1;
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--explore"], {
      stdin: new Blob([JSON.stringify(job)]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: limitMs,
      killSignal: "SIGKILL",
    });
    const [text, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (child.signalCode === "SIGKILL")
      throw new Error(`the search did not end within ${limitMs / 1000} s`);
    if (child.exitCode !== 0) throw new Error(errors.trim() || `exit ${child.exitCode}`);
    return JSON.parse(text) as Outcome;
  } finally {
    running -= 1;
    queue.shift()?.();
  }
}

const fullTrace = (trace: Step[]): string[] =>
  trace.flatMap(({ call, changed }, index) => [
    `    ${index}. ${call}`,
    ...changed.map((line) => `         ${line}`),
  ]);

const messageOf = (error: unknown): string => (error as Error).message;

type Options = { trace?: boolean; alone?: boolean; limitMs?: number };

/** Checks one model as it is and with each known bug; the lines to print, failures marked FAIL. */
export async function runModel(
  model: Model,
  source: string,
  { trace: showTraces = false, alone = false, limitMs = LIMIT_MS }: Options = {},
): Promise<string[]> {
  const name = path.basename(model.file, ".tla.ts");
  const file = path.resolve(REPO, model.file);
  const search = (set: Record<string, string>, only?: readonly string[]) =>
    exploreWithin(limitMs, withConstants(source, set), file, only);

  const asIs = async (): Promise<string[]> => {
    const { invariants, states, violations } = await search({});
    const lost = model.invariants.filter((invariant) => !invariants.includes(invariant));
    if (lost.length > 0) return [`FAIL ${name}: TLA-ts does not check ${lost.join(", ")}`];
    if (violations.length === 0)
      return [`ok   ${name}: ${states} states, ${invariants.join(", ")} hold`];
    return violations.flatMap(({ invariant, trace }) => [
      `FAIL ${name}: ${invariant} does not hold; the shortest way:`,
      ...fullTrace(trace),
    ]);
  };

  const withBug = async (bug: Bug): Promise<string[]> => {
    const { states, violations } = await search(bug.set, bug.breaks);
    const missed = bug.breaks.filter(
      (invariant) => !violations.some((violation) => violation.invariant === invariant),
    );
    if (missed.length > 0)
      return [
        `FAIL ${name}: the model cannot find ${bug.name}: ${missed.join(", ")} holds in ${states} states`,
      ];
    const lines = violations.flatMap(({ invariant, trace }) => [
      `ok   ${name}: finds ${bug.name}: ${invariant} fails`,
      ...(showTraces
        ? fullTrace(trace)
        : [
            `       ${trace
              .slice(1)
              .map(({ call }) => call)
              .join(", ")}`,
          ]),
    ]);
    if (!alone || !bug.alone) return lines;
    const others = model.invariants.filter((invariant) => !bug.breaks.includes(invariant));
    const rest = await search(bug.set, others);
    return rest.violations.length > 0
      ? [
          `FAIL ${name}: ${bug.name} also breaks ${rest.violations.map(({ invariant }) => invariant).join(", ")}`,
        ]
      : [...lines, `       the other invariants hold (${rest.states} states)`];
  };

  const settled = await Promise.all([
    asIs().catch((error: unknown) => [`FAIL ${name}: ${messageOf(error)}`]),
    ...model.bugs.map((bug) =>
      withBug(bug).catch((error: unknown) => [`FAIL ${name}: ${bug.name}: ${messageOf(error)}`]),
    ),
  ]);
  return settled.flat();
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--explore") {
    try {
      const job = JSON.parse(await Bun.stdin.text()) as Parameters<typeof explore>;
      await Bun.write(Bun.stdout, JSON.stringify(await explore(...job)));
    } catch (error) {
      await Bun.write(Bun.stderr, messageOf(error));
      process.exitCode = 1;
    }
  } else {
    const files = args.filter((arg) => !arg.startsWith("--"));
    const models = files.length
      ? files.map((file) => ({ file: path.resolve(file), sources: [], invariants: [], bugs: [] }))
      : MODELS;
    const options = { trace: args.includes("--trace"), alone: args.includes("--alone") };
    const results = models.map(async (model) => {
      try {
        const source = readFileSync(path.resolve(REPO, model.file), "utf8");
        return await runModel(model, source, options);
      } catch (error) {
        return [`FAIL ${model.file}: ${messageOf(error)}`];
      }
    });
    for (const result of results) {
      const lines = await result;
      console.log(lines.join("\n"));
      if (lines.some((line) => line.startsWith("FAIL "))) process.exitCode = 1;
    }
  }
}
