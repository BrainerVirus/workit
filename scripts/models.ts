#!/usr/bin/env bun
// Model checks Workit's own concurrent protocols with TLA-ts (npm `tla`):
// every order of the steps in test/models/*.tla.ts, and a crash after any.
//
//   bun run models                 check every model, and that it finds its known bugs
//   bun run models --trace         print the known bugs' traces state by state
//   bun run models <file.tla.ts>…  check other model files
//
// A model that loads nothing, skips a function or explores nothing fails:
// `tla` itself exits 0 for it. docs/agents/testing.md says how to change one.
import { readFileSync } from "node:fs";
import path from "node:path";
import { check, compile, formatValue, parseConfig } from "tla";

const REPO = path.resolve(import.meta.dir, "..");

type Bug = {
  name: string;
  /** The model's constants that put the bug in. */
  set: Record<string, string>;
  /** The invariant that must fail then. */
  breaks: string;
  /** The code has this defect today: drop the entry with its fix. */
  open?: true;
};

export type Model = { file: string; invariants: string[]; bugs: Bug[] };

export const MODELS: readonly Model[] = [
  {
    file: "test/models/worktree-trash.tla.ts",
    invariants: ["oneHolder", "trashIsListed", "commitIsKept", "onlyExpiredGoes"],
    bugs: [
      {
        name: "git's two-step worktree lock (#1272)",
        set: { LOCK: "two-step" },
        breaks: "oneHolder",
      },
      {
        name: "a restore while the cleanup still deletes the branch",
        set: { RESTORE_WAITS: "until-moved" },
        breaks: "commitIsKept",
        open: true,
      },
    ],
  },
  {
    file: "test/models/launch-binding.tla.ts",
    invariants: ["oneRunner", "holdIsAlone", "judgeStaysJudge"],
    bugs: [
      {
        name: "a late start that looks for no other holder (#1270)",
        set: { LATE_START: "just starts" },
        breaks: "oneRunner",
      },
      {
        name: "a child of an unknown agent continued as an implementer",
        set: { UNKNOWN_AGENT: "adopted" },
        breaks: "judgeStaysJudge",
      },
    ],
  },
];

type Step = { call: string; changed: string[] };
export type Outcome = {
  invariants: string[];
  states: number;
  /** The first invariant that fails, by the shortest way there; null when all hold. */
  violation: { invariant: string; trace: Step[] } | null;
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

/** Every order of the model's steps; throws when that proves nothing. `only` checks one invariant. */
export async function explore(source: string, fileName: string, only?: string): Promise<Outcome> {
  const spec = await compile({ source, fileName });
  // What TLA-ts skips or narrows; its types leave the field out, so a new version may drop it.
  const { notes } = spec as { notes?: unknown };
  if (!Array.isArray(notes)) throw new Error("this TLA-ts version does not say what it skips");
  if (notes.length > 0) throw new Error(`TLA-ts left something out:\n${notes.join("\n")}`);
  const config = parseConfig(spec.config);
  const { invariants } = config;
  if (invariants.length === 0) throw new Error("the model has no invariant");
  if (only !== undefined) {
    if (!invariants.includes(only)) throw new Error(`the model has no invariant ${only}`);
    config.invariants = [only];
  }
  const printed: string[] = [];
  const result = await check({ ...spec, config, onPrint: (line) => void printed.push(line) });
  const states = result.distinctStates;
  if (result.status === "invariant-violation" && result.violation) {
    let before: Record<string, string> = {};
    const trace = result.violation.trace.map(({ label, state }) => {
      const now = Object.fromEntries(
        Object.entries(state).map(([name, value]) => [name, formatValue(value)]),
      );
      const changed = Object.keys(now)
        .filter((name) => now[name] !== before[name])
        .map((name) => `${name} = ${now[name]}`);
      before = now;
      return { call: label?.replace(/ line \d.*$/su, "") ?? "start", changed };
    });
    return { invariants, states, violation: { invariant: result.violation.name, trace } };
  }
  if (result.status !== "success" || result.queuedStates > 0)
    throw new Error(`the check stopped: ${result.status}\n${printed.slice(-20).join("\n")}`);
  // One state is the start alone: no step ever ran.
  if (states < 2) throw new Error(`the check explored ${states} states: no step ran`);
  return { invariants, states, violation: null };
}

const fullTrace = (trace: Step[]): string[] =>
  trace.flatMap(({ call, changed }, index) => [
    `    ${index}. ${call}`,
    ...changed.map((line) => `         ${line}`),
  ]);

/** Checks one model and its known bugs; whether all is as it must be. */
export async function runModel(
  model: Model,
  source: string,
  out: (line: string) => void,
  showTraces = false,
): Promise<boolean> {
  const name = path.basename(model.file, ".tla.ts");
  const file = path.resolve(REPO, model.file);
  let ok = true;
  const fail = (line: string) => {
    ok = false;
    out(`FAIL ${name}: ${line}`);
  };
  try {
    const { invariants, states, violation } = await explore(source, file);
    const lost = model.invariants.filter((invariant) => !invariants.includes(invariant));
    if (lost.length > 0) fail(`TLA-ts does not check ${lost.join(", ")}`);
    if (violation) {
      fail(`${violation.invariant} does not hold (${states} states explored); the shortest way:`);
      for (const line of fullTrace(violation.trace)) out(line);
    } else out(`ok   ${name}: ${states} states, ${invariants.join(", ")} hold`);
  } catch (error) {
    fail((error as Error).message);
  }
  for (const bug of model.bugs) {
    try {
      const { states, violation } = await explore(withConstants(source, bug.set), file, bug.breaks);
      if (!violation) {
        fail(
          `${bug.breaks} holds in ${states} states with the known bug in, so the model cannot find it: ${bug.name}`,
        );
        continue;
      }
      const { trace } = violation;
      out(
        `${bug.open ? "OPEN" : "ok  "} ${name}: ${bug.open ? "the code still has" : "finds"} ${bug.name}: ${bug.breaks} fails (${states} states)`,
      );
      if (showTraces) for (const line of fullTrace(trace)) out(line);
      else
        out(
          `       ${trace
            .slice(1)
            .map(({ call }) => call)
            .join(", ")}`,
        );
    } catch (error) {
      fail(`${bug.name}: ${(error as Error).message}`);
    }
  }
  return ok;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const files = args.filter((arg) => arg !== "--trace");
  const models = files.length
    ? files.map((file) => ({ file: path.resolve(file), invariants: [], bugs: [] }))
    : MODELS;
  let failed = false;
  for (const model of models) {
    try {
      const source = readFileSync(path.resolve(REPO, model.file), "utf8");
      const ok = await runModel(model, source, console.log, args.includes("--trace"));
      failed ||= !ok;
    } catch (error) {
      failed = true;
      console.log(`FAIL ${model.file}: ${(error as Error).message}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}
