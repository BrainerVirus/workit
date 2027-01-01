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
export type Model = {
  file: string;
  sources: string[];
  invariants: string[];
  /** One search for each value of this constant, which together are the whole model. */
  parts?: { constant: string; values: string[] };
  bugs: Bug[];
};

export const MODELS: readonly Model[] = [
  {
    file: "test/models/worktree-trash.tla.ts",
    sources: [
      "packages/workit-core/src/core/claim.ts",
      "packages/workit-core/src/core/cleanup.ts",
      "packages/workit-core/src/core/store-lock.ts",
      "packages/workit-core/src/fanout-worktree.ts",
    ],
    invariants: [
      "oneCleanup",
      "oneAtWork",
      "trashIsListed",
      "commitIsKept",
      "keptIsKept",
      "restoredStays",
      "onlyDueGoes",
      "restoredIsWhole",
    ],
    parts: {
      constant: "USER",
      values: ["changes files", "commits", "keeps the worktree", "keeps the branch"],
    },
    bugs: [
      {
        name: "git's two-step worktree lock and no claim (#1272)",
        set: { CLAIMS: "no cleanup", LOCK: "two steps", USER: "does nothing" },
        breaks: ["oneCleanup"],
      },
      {
        name: "a restore without a claim beside a purge (#1275)",
        set: { CLAIMS: "no restore", USER: "does nothing" },
        breaks: ["restoredIsWhole"],
      },
      {
        name: "a restore without a claim beside a cleanup (#1275)",
        set: { CLAIMS: "no restore", USER: "does nothing" },
        breaks: ["restoredStays"],
      },
      {
        name: "two commands that take over the claim of a dead one",
        set: { TAKE_OVER: "whoever saw it", USER: "does nothing" },
        breaks: ["oneAtWork"],
      },
      {
        name: "two cleanups that delete one branch without a claim of it (#1302)",
        set: { BRANCH_CLAIM: "none", USER: "does nothing" },
        breaks: ["commitIsKept"],
      },
      {
        name: "a branch deleted by name after a late commit (#1302)",
        set: { DELETE_BY: "name", USER: "commits" },
        breaks: ["commitIsKept"],
        alone: true,
      },
      {
        name: "a cleanup that deletes a branch just restored (#1302)",
        set: { RESTORE_HOLD: "none", USER: "does nothing" },
        breaks: ["restoredStays"],
      },
      {
        name: "a purge that reads the keeps before its claim (#1305)",
        set: { PURGE_KEEPS: "before the claim", USER: "keeps the worktree" },
        breaks: ["onlyDueGoes"],
        alone: true,
      },
      {
        name: "a purge that reads only the age",
        set: { PURGE_READS: "only the age", USER: "changes files" },
        breaks: ["onlyDueGoes"],
        alone: true,
      },
      {
        name: "a branch deleted without a backup",
        set: { BACKUP: "never", USER: "does nothing" },
        breaks: ["commitIsKept"],
        alone: true,
      },
      {
        name: "a backup purged before its days are over",
        set: { BACKUP_AGE: "any", USER: "does nothing" },
        breaks: ["commitIsKept"],
        alone: true,
      },
      {
        name: "a backup purged although its branch is kept (#1305)",
        set: { BACKUP_KEEPS: "never read", USER: "keeps the branch" },
        breaks: ["keptIsKept"],
        alone: true,
      },
      {
        name: "a restore of what a dead purge left (#1275)",
        set: { RESTORE_READS: "nothing", USER: "does nothing" },
        breaks: ["restoredIsWhole"],
      },
      {
        name: "a restore mark written in two steps and removed without a claim (#1311)",
        set: { MARK: "in two steps", USER: "does nothing" },
        breaks: ["restoredStays"],
      },
      {
        name: "a restore that unlocks before it moves",
        set: { RESTORE_UNLOCKS: "first", USER: "does nothing" },
        breaks: ["trashIsListed"],
      },
    ],
  },
  {
    file: "test/models/opencode-launch.tla.ts",
    sources: [
      "packages/workit-opencode/src/v2/lifecycle.ts",
      "packages/workit-opencode/src/v2/worktree-holds.ts",
    ],
    invariants: ["oneRunner", "ownChild", "judgeStaysJudge", "endedIsFree"],
    parts: {
      constant: "FIRST",
      values: ["implementer, no reload", "implementer, no cancel", "untracked", "judge"],
    },
    bugs: [
      {
        name: "a launch on a worktree that a worker holds (#1270)",
        set: { HOLDER: "is ignored", FIRST: "implementer, no reload" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a child that starts after its hold ran out, beside another worker (#1270)",
        set: { LATE_START: "no holder", FIRST: "implementer, no reload" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a child bound to the first launch that fits it (#1281)",
        set: { CREATED: "the first fit", FIRST: "implementer, no reload" },
        breaks: ["ownChild"],
        alone: true,
      },
      {
        name: "a judge continued as an implementer (#1270)",
        set: { UNKNOWN_AGENT: "adopted", FIRST: "judge" },
        breaks: ["judgeStaysJudge"],
        alone: true,
      },
      {
        name: "a reload that forgets a launch (#1270)",
        set: { RELOAD: "drops the line", FIRST: "implementer, no cancel" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a failed launch that keeps its worktree",
        set: { FAILED_CALL: "changes nothing", FIRST: "implementer, no reload" },
        breaks: ["endedIsFree"],
        alone: true,
      },
      {
        name: "known limit: a late child bound beside a cancelled worker that still runs (#1330)",
        set: { LATE_HOLDER: "is any", FIRST: "implementer, no reload" },
        breaks: ["oneRunner"],
      },
    ],
  },
  // An end, a start or a result changes nothing but a row, from what the host
  // shows then. So what #1298, #1303 and #1309 fixed one by one cannot take or
  // keep a worktree any more: an end that is lost, queued or of another run, a
  // result before older events, a continuation in the tick before an end is read.
  {
    file: "test/models/opencode-continue.tla.ts",
    sources: [
      "packages/workit-opencode/src/v2/lifecycle.ts",
      "packages/workit-opencode/src/v2/worktree-holds.ts",
    ],
    invariants: ["oneRunner", "endedIsFree", "rowFollowsHost"],
    parts: {
      constant: "MISHAP",
      values: [
        "a second message, the first fails",
        "a second message, only it fails",
        "a second message at once, none fails",
        "a second message, the first joins a run",
        "a second message before the first starts a run",
        "a second message after the first starts a run",
        "a cancel",
        "a reload",
        "a silent host",
        "a server killed in a run",
        "a server killed in a run, after a message",
        "a server killed in a run, which goes on",
        "a server killed between runs",
        "a message before the first run",
      ],
    },
    bugs: [
      {
        name: "a launch that asks nobody who holds the worktree (#1270)",
        set: { HOLDER: "nobody", MISHAP: "nothing" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a cancelled worker whose child still runs, by its row (#1326)",
        set: { HOLDER: "the row says", MISHAP: "a cancel" },
        breaks: ["oneRunner"],
        alone: true,
      },
      {
        name: "a launch that decides on rows that changed while the host was asked (#1326)",
        set: { LOOK: "of any rows", MISHAP: "nothing" },
        breaks: ["oneRunner"],
      },
      {
        name: "a message that does not hold the worktree (#1309)",
        set: { LEASE: "none", MISHAP: "nothing" },
        breaks: ["oneRunner"],
      },
      {
        name: "a failed message that keeps the worktree (#1303)",
        set: { FAILED_CALL: "changes nothing", MISHAP: "nothing" },
        breaks: ["endedIsFree"],
        alone: true,
      },
      {
        name: "a run that died with its server and holds after a cancel (#1326)",
        set: { DEAD_RUN: "is believed", MISHAP: "a server killed in a run" },
        breaks: ["endedIsFree"],
        alone: true,
      },
      {
        name: "an end that could not be written and is forgotten (#1298)",
        set: { OWED: "is forgotten", MISHAP: "a silent host" },
        breaks: ["rowFollowsHost"],
        alone: true,
      },
      {
        name: "an end that came while no plugin listened (#1298)",
        set: { FIRST_LOOK: "never", MISHAP: "a reload" },
        breaks: ["rowFollowsHost"],
        alone: true,
      },
      {
        name: "a cancelled run whose start is handled late and shows the worker as running",
        set: { LATE_START: "runs again", MISHAP: "a cancel" },
        breaks: ["rowFollowsHost"],
        alone: true,
      },
      {
        name: "known limit: a cancelled message that runs all the same (#1326)",
        set: { CANCELLED: "meets a rival", MISHAP: "a cancel" },
        breaks: ["oneRunner"],
      },
      {
        name: "known limit: a run that starts late after a reload (#1326)",
        set: { STARTS: "at any time", MISHAP: "a reload" },
        breaks: ["oneRunner"],
      },
      {
        name: "known limit: a launch while the host is silent (#1326)",
        set: { SILENT: "meets a run", MISHAP: "a silent host" },
        breaks: ["oneRunner"],
      },
    ],
  },
  {
    file: "test/models/deny-spool.tla.ts",
    sources: [
      "packages/workit-core/src/hooks/deny-spool.ts",
      "packages/workit-core/src/store/events/record.ts",
    ],
    invariants: ["noDroppedDenial", "noDuplicateRow", "noStrandedFile"],
    bugs: [
      {
        name: "legacy single-file rename drops an open-fd writer's denial",
        set: { WRITE_MODE: "shared-append" },
        breaks: ["noDroppedDenial"],
        alone: true,
      },
      {
        name: "direct O_EXCL create-then-write lets a drainer unlink an empty file before the line lands",
        set: { WRITE_MODE: "direct-open-write" },
        breaks: ["noDroppedDenial"],
        alone: true,
      },
      {
        name: "unlinking before SQLite COMMIT drops denials on crash or SQLITE_BUSY",
        set: { UNLINK_ORDER: "before-commit" },
        breaks: ["noDroppedDenial"],
        alone: true,
      },
      {
        name: "plain INSERT without dedup_key duplicates rows on concurrent drains or post-commit crash",
        set: { DEDUP: "plain-insert" },
        breaks: ["noDuplicateRow"],
        alone: true,
      },
      {
        name: "legacy PID-claim rename strands a file permanently on PID reuse",
        set: { CLAIM_MODE: "pid-rename" },
        breaks: ["noStrandedFile"],
        alone: true,
      },
    ],
  },
  // Its steps append rows and ask the real rules: needs-rules.ts imports nothing, so TLA-ts can run it.
  {
    file: "test/models/open-question.tla.ts",
    sources: [
      "packages/workit-core/src/needs-rules.ts",
      "packages/workit-core/src/hooks/needs-you.ts",
    ],
    invariants: ["thePersonCanSeeIt", "theAgentHearsOfIt"],
    bugs: [
      {
        name: "trace A: a newer list lacks the question, nobody writes there again and no view names it (#1510)",
        set: { SEES: "nobody" },
        breaks: ["thePersonCanSeeIt"],
      },
      {
        name: "trace B: six messages about other things hide it, as before #1510",
        set: { MESSAGES: "counted" },
        breaks: ["thePersonCanSeeIt"],
      },
      {
        name: "trace C: a wrong `Settled:` line that nobody can see",
        set: { SETTLED: "nothing" },
        breaks: ["thePersonCanSeeIt"],
      },
      {
        name: "trace D: the file that names what the agent is owed is lost before it heard",
        set: { FILE: "what is owed" },
        breaks: ["theAgentHearsOfIt"],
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
    const declared = new RegExp(`^(const ${name} = )"[^"]*"( as\\s[^;]+;)$`, "mu");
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

/** A search longer than this is taken not to end; `bun run models` prints how long the slowest took. */
const LIMIT_MS = 90_000;
/** Searches at once. Each takes more than a core: four end no sooner than three, and each takes twice as long. */
const PARALLEL = Math.min(2, os.availableParallelism());
let running = 0;
let slowestMs = 0;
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
  const startedAt = performance.now();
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
    slowestMs = Math.max(slowestMs, performance.now() - startedAt);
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

  const asIs = async (part?: string): Promise<string[]> => {
    const set = model.parts && part ? { [model.parts.constant]: part } : {};
    const { invariants, states, violations } = await search(set);
    const what = model.parts && part ? `${name} (${model.parts.constant}: ${part})` : name;
    const lost = model.invariants.filter((invariant) => !invariants.includes(invariant));
    if (lost.length > 0) return [`FAIL ${name}: TLA-ts does not check ${lost.join(", ")}`];
    if (violations.length === 0)
      return [`ok   ${what}: ${states} states, ${invariants.join(", ")} hold`];
    return violations.flatMap(({ invariant, trace }) => [
      `FAIL ${what}: ${invariant} does not hold; the shortest way:`,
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
    ...(model.parts?.values ?? [undefined]).map((part) =>
      asIs(part).catch((error: unknown) => [`FAIL ${name}: ${messageOf(error)}`]),
    ),
    ...model.bugs.map((bug) =>
      withBug(bug).catch((error: unknown) => [`FAIL ${name}: ${bug.name}: ${messageOf(error)}`]),
    ),
  ]);
  return settled.flat();
}

/** Resolves CLI model paths to their registered MODELS entry (preserving parts, invariants and bugs). */
export function selectModels(files: readonly string[]): readonly Model[] {
  if (files.length === 0) return MODELS;
  return files.map((file) => {
    const resolved = path.resolve(file);
    const fromRepo = path.resolve(REPO, file);
    return (
      MODELS.find((model) => {
        const modelPath = path.resolve(REPO, model.file);
        return modelPath === resolved || modelPath === fromRepo;
      }) ?? {
        file: resolved,
        sources: [],
        invariants: [],
        bugs: [],
      }
    );
  });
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
    const models = selectModels(files);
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
    console.log(
      `the slowest search took ${Math.round(slowestMs / 1000)} s of its ${LIMIT_MS / 1000} s`,
    );
  }
}
