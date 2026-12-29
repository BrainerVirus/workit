// `workit handoff` (design §2.1 S13): a compact resume brief for the
// checked-out branch, built from git and the shared ledger, so another
// session or worktree can pick up without an export/import step.
//
//   workit handoff [--note "<intent/progress>"] [--next "<next steps>"] [--record] [--last n] [--json]
//   workit handoff --task <id>      # the v1 task export, unchanged until S15
//
// --record appends the brief's note and next step to the ledger as a
// `handoff` row. The newest recorded step is the next brief's `next:` line,
// with its age and, when its branch landed or is gone, why it may be outdated;
// the computed gate command then follows as `gates:`. In --json, `next` stays
// the --next given now or the computed command; the recorded step is `recordedNext`.
//
// After the next step come what waits for the person, what runs and what failed
// in the repository: the text `workit catch-up --agent` prints.
//
// The printed brief stays within MAX_BRIEF_BYTES (#426): a longer one is cut
// in the middle (its note and next step always print) and the whole brief is
// written under the store's handoffs/ dir (`workit dir handoffs`), whose path the brief names.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readCatchUp } from "@workit-dev/core/src/catch-up";
import { runningNow } from "@workit-dev/core/src/catch-up-running";
import { recapLines } from "@workit-dev/core/src/catch-up-agent";
import {
  actorFromEnv,
  buildHandoff,
  recordHandoff,
  storeRoot,
  type HandoffBrief,
  type RecordedNext,
} from "@workit-dev/core/src/ledger";
import { triggerAutoGc } from "@workit-dev/core/src/hooks/auto-gc";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit handoff [--note <text>] [--next <text>] [--record] [--last <n>] [--json]";

/** The printed brief's bound; the full brief goes to a file. */
export const MAX_BRIEF_BYTES = 4096;

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "no commit");

/** `recap`: what `workit catch-up --agent` says of the repository and the brief does not have. */
type Brief = HandoffBrief & { recorded: string | null; recap: string[] };

const ago = (at: string): string => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000));
  if (Number.isNaN(minutes)) return `at ${at}`;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
};

/** Text cut to `max` bytes, never mid-character. */
const cutText = (text: string, max: number): string =>
  Buffer.byteLength(text) <= max
    ? text
    : `${Buffer.from(text)
        .subarray(0, max)
        .toString()
        .replace(/\uFFFD$/u, "")}… (cut)`;

/** A recorded step with its note, age and session; its text is cut, never those. */
const recordedLine = (step: RecordedNext, max: number): string =>
  `${step.outdated ? `possibly outdated (${step.outdated}): ` : ""}${cutText(step.text, max)}${step.note ? ` (note: ${cutText(step.note, max / 2)})` : ""} [recorded ${ago(step.at)}${step.session ? ` by ${step.session}` : ""}]`;

const OTHER_STEP_BYTES = 120;

const otherLines = (steps: RecordedNext[], count: number): string[] => {
  if (count === 0) return [];
  return [
    `others: ${count} more recorded next step${count === 1 ? "" : "s"} on this branch`,
    ...steps.map(
      (step) => `  ${recordedLine(step, OTHER_STEP_BYTES).replaceAll(/\s*[\r\n]+\s*/gu, " ")}`,
    ),
    ...(count > steps.length ? [`  … and ${count - steps.length} more`] : []),
  ];
};

/**
 * What to do next: the step given now, else the newest recorded one, else the
 * computed command, which otherwise follows as `gates:`; then the other
 * sessions' steps. Recorded texts are cut to `max` bytes.
 */
export function nextLines(brief: HandoffBrief, max = Number.POSITIVE_INFINITY): string[] {
  const { recordedNext } = brief;
  const gates = `gates:  ${brief.nextCommand}`;
  const others = otherLines(brief.otherNexts, brief.otherNextCount);
  if (brief.nextGiven) return [`next:   ${cutText(brief.next, max)}`, gates, ...others];
  if (!recordedNext) return [`next:   ${brief.nextCommand}`];
  return [`next:   ${recordedLine(recordedNext, max)}`, gates, ...others];
}

/** The brief as lines: `body` may be cut, `tail` (note, next step, recording) always prints. */
function render(brief: Brief, max?: number): { body: string[]; tail: string[] } {
  const lines = [
    `branch: ${brief.branch ?? "(detached)"} @ ${short(brief.head)}${brief.subject ? ` ${brief.subject}` : ""}`,
  ];
  if (brief.base)
    lines.push(
      `base:   ${brief.base}${brief.ahead === null ? "" : ` (ahead ${brief.ahead}, behind ${brief.behind})`}`,
    );
  lines.push(
    brief.dirty.dirty
      ? `dirty:  ${brief.dirty.files} file(s): ${brief.dirty.paths.join(", ")}${brief.dirty.files > brief.dirty.paths.length ? ", …" : ""}`
      : "dirty:  clean",
  );
  if (brief.stack)
    lines.push(
      `stack:  ${brief.stack.name} ${brief.stack.index}/${brief.stack.size}${brief.stack.parent ? ` on ${brief.stack.parent}` : ""}`,
    );
  if (brief.pr !== null) lines.push(`pr:     #${brief.pr}`);
  lines.push(
    `verdict: current ${brief.verdict.current}; ${brief.verdict.accepted ? "accepted" : `not accepted (${brief.verdict.reasons.join(", ")})`}`,
    ...brief.verdict.verdicts.map(
      (entry) =>
        `  ${entry.kind}: ${entry.basis}${entry.accepted ? ", accepted" : ` (${entry.reasons.join(", ")})`}  ${entry.summary}`,
    ),
  );
  if (brief.checks.length)
    lines.push(
      "checks:",
      ...brief.checks.map(
        (check) =>
          `  ${check.name}: ${check.result ?? "?"} (${check.fresh ? "fresh" : "stale"})${check.interruptedSince ? `; a later run was interrupted by ${check.interruptedSince}` : ""}`,
      ),
    );
  if (brief.rulings.length)
    lines.push("rulings:", ...brief.rulings.map((row) => `  #${row.seq} ${row.summary}`));
  if (brief.lastHandoff && brief.lastHandoff.at !== brief.recordedNext?.at)
    lines.push(
      `last handoff (${brief.lastHandoff.at}): ${brief.lastHandoff.next}${brief.lastHandoff.note ? ` (note: ${brief.lastHandoff.note})` : ""}`,
    );
  if (brief.recent.length)
    lines.push(
      "recent ledger:",
      ...brief.recent.map(
        (row) =>
          `  #${row.seq} ${row.type}${row.branch ? ` [${row.branch}]` : ""}${row.labels.length ? ` (${row.labels.join(", ")})` : ""}  ${row.outdated ? `possibly outdated (${row.outdated}): ` : ""}${row.summary}`,
      ),
    );
  const tail: string[] = [];
  if (brief.note) tail.push(`note:   ${brief.note}`);
  tail.push(...nextLines(brief, max));
  if (brief.recorded) tail.push(`recorded handoff ${brief.recorded}`);
  return { body: lines, tail };
}

const bytes = (lines: string[]): number => Buffer.byteLength(`${lines.join("\n")}\n`);

const TAIL_TEXT_BYTES = 480;

/** The brief within MAX_BRIEF_BYTES, writing the whole one to a file when it is longer. */
function bounded(brief: Brief, cwd: string): string[] {
  const { body, tail } = render(brief);
  // The branch line, then the note/next step, then the evidence: an agent reads the top.
  const [first, ...evidence] = body;
  const rest = [...brief.recap, ...evidence];
  if (bytes([first, ...tail, ...rest]) <= MAX_BRIEF_BYTES) return [first, ...tail, ...rest];
  const store = storeRoot(cwd);
  let file: string | null = null;
  if (store.ok)
    try {
      const dir = path.join(store.value.root, "handoffs"); // = `workit dir handoffs`
      fs.mkdirSync(dir, { recursive: true });
      file = path.join(dir, `${(brief.branch ?? "detached").replaceAll(/[^\w.-]+/gu, "-")}.txt`);
      fs.writeFileSync(file, `${[first, ...tail, ...rest].join("\n")}\n`, {
        mode: 0o600,
      });
    } catch {
      file = null;
    }
  const pointer = `… cut to ${MAX_BRIEF_BYTES} bytes; full brief: ${file ?? "not written (workit handoff --json has it all)"}`;
  const cappedTail = render(
    { ...brief, note: brief.note && cutText(brief.note, TAIL_TEXT_BYTES) },
    TAIL_TEXT_BYTES,
  ).tail;
  const kept: string[] = [];
  for (const line of rest) {
    const cut = line.length > 400 ? `${line.slice(0, 400)}…` : line;
    if (bytes([first, ...cappedTail, ...kept, cut, pointer]) > MAX_BRIEF_BYTES) break;
    kept.push(cut);
  }
  return [first, ...cappedTail, ...kept, pointer];
}

async function resumeBrief(argv: string[], io: Io): Promise<number> {
  let values: { note?: string; next?: string; record?: boolean; last?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        note: { type: "string" },
        next: { type: "string" },
        record: { type: "boolean" },
        last: { type: "string" },
        json: { type: "boolean" },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    return emit(io, fail("invalid_input", (error as Error).message, { unblock: USAGE }));
  }
  const last = values.last === undefined ? 10 : Number(values.last);
  if (!Number.isInteger(last) || last < 1)
    return emit(
      io,
      fail("invalid_input", "--last must be a positive integer", {
        unblock: USAGE,
      }),
    );
  const actor = actorFromEnv(io.env);
  const built = buildHandoff(io.cwd, {
    last,
    session: actor.session,
    note: values.note ?? null,
    next: values.next ?? null,
  });
  if (!built.ok)
    return emit(io, fail(built.code, built.error, built.unblock ? { unblock: built.unblock } : {}));
  const data = built.value;
  const state = readCatchUp(io.cwd, { session: null, env: io.env, running: runningNow });
  const recap = state.ok ? recapLines(state.value, "brief") : [];
  let recorded: string | null = null;
  if (values.record) {
    const row = recordHandoff(
      { cwd: io.cwd, actor, branch: data.branch },
      { note: data.note, next: data.next, nextGiven: data.nextGiven },
    );
    if (!row.ok) return emit(io, fail(row.code, row.error, { data: { ...data, recorded, recap } }));
    recorded = row.value.id;
  }
  // #1248: trigger rate-limited detached auto-cleanup after a handoff.
  triggerAutoGc(io.cwd, io.env);
  return emit(io, ok({ ...data, recorded, recap }), (brief) => bounded(brief, io.cwd));
}

export async function run(argv: string[], io: Io): Promise<number> {
  if (!argv.some((arg) => arg === "--task" || arg.startsWith("--task=")))
    return resumeBrief(argv, io);
  const { runTaskCommand } = await import("../task");
  return runTaskCommand(["handoff", ...argv], {
    cwd: io.cwd,
    out: { write: io.stdout },
    err: { write: io.stderr },
  });
}
