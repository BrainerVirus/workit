// #1235: the hook shell tokenizer (segmentsOf) checked against tree-sitter's
// bash and PowerShell grammars, and against the real shells where installed.
//
// Every corpus literal (hook-corpus.ts) and the generated commands go through
// both parsers. Skipped: literals tree-sitter parses with a syntax error or
// segmentsOf cannot analyze (neither reading is evidence there), and test titles
// (`Given …, When …`), which are prose. Every remaining disagreement must be in
// shell-oracle.allowlist.json with who is right and why; an unlisted one fails,
// and so does an entry that no longer disagrees.
//
// The real shells are the final word: bash prints the argv of each probe-able
// literal (shell-oracle.ts bashArgv: never the command itself), PowerShell's own
// parser reads each literal (pwshArgv: parsed, never run). An entry's `right`
// must match what the real shell says, and an entry settled by a shell names it
// in `settledBy`.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";
import { modelTimeout, spawnHeavyTimeout } from "@/test/shared/timeouts";
import { hookCorpus } from "./hook-corpus";
import {
  bashArgv,
  bashProbeText,
  generatedCommands,
  isTestTitle,
  loadTreeSitter,
  onPath,
  pwshArgv,
  type Reading,
  realVerdict,
  segmentsReading,
  type TreeSitter,
} from "./shell-oracle";

/**
 * Who reads the command as the shell does: `segmentsOf` or `tree-sitter`, or
 * `neither`; `by-design` when segmentsOf departs from argv on purpose (it
 * respells `env` assignments so every reader skips them); `not-shell` for prose
 * or code that is no command (the real shell is not asked).
 */
type Right = "segmentsOf" | "tree-sitter" | "neither" | "by-design" | "not-shell";
type Entry = { command: string; right: Right; reason: string; settledBy?: "bash" | "pwsh" };
type Allowlist = Record<ShellDialect, Entry[]>;

const ALLOWLIST_FILE = path.join(import.meta.dir, "shell-oracle.allowlist.json");
const allowlist = JSON.parse(readFileSync(ALLOWLIST_FILE, "utf8")) as Allowlist;
const RIGHTS = new Set<Right>(["segmentsOf", "tree-sitter", "neither", "by-design", "not-shell"]);
const SHELLS = { posix: "bash", powershell: "pwsh" } as const;

const { corpus } = hookCorpus();
const commandsOf = (dialect: ShellDialect) => [
  ...new Set([...corpus, ...generatedCommands(dialect)]),
];

type Compared = { command: string; ours: Reading; theirs: Reading };
type Outcome = { compared: Compared[]; disagreements: Map<string, Compared> };

let treeSitter: TreeSitter;
const outcomes = {} as Record<ShellDialect, Outcome>;

beforeAll(async () => {
  // The PowerShell grammar's wasm compiles in about 3 s on a loaded machine: once per file.
  treeSitter = await loadTreeSitter();
  for (const dialect of ["posix", "powershell"] as const) {
    const compared: Compared[] = [];
    const disagreements = new Map<string, Compared>();
    for (const command of commandsOf(dialect)) {
      if (isTestTitle(command)) continue;
      const ours = segmentsReading(command, dialect);
      const theirs = treeSitter.read(command, dialect);
      if (!ours || !theirs) continue;
      const row = { command, ours, theirs };
      compared.push(row);
      if (ours.lines.join("\n") !== theirs.lines.join("\n")) disagreements.set(command, row);
    }
    outcomes[dialect] = { compared, disagreements };
  }
}, modelTimeout());

const describeRow = ({ command, ours, theirs }: Compared) =>
  `${JSON.stringify(command)}\n  segmentsOf:  ${ours.lines.join(" | ")}\n  tree-sitter: ${theirs.lines.join(" | ")}`;

describe.each(["posix", "powershell"] as const)("%s", (dialect) => {
  const entries = allowlist[dialect];
  const listed = new Map(entries.map((entry) => [entry.command, entry]));

  test("the allowlist is well formed: one entry per command, a known `right`, a reason", () => {
    expect(listed.size).toBe(entries.length);
    const bad = entries.filter(
      (entry) =>
        !RIGHTS.has(entry.right) ||
        !entry.reason.trim() ||
        (entry.settledBy !== undefined && entry.settledBy !== SHELLS[dialect]) ||
        (entry.right === "not-shell" && entry.settledBy !== undefined),
    );
    expect(bad).toEqual([]);
  });

  test("most of the corpus is compared, not skipped", () => {
    expect(outcomes[dialect].compared.length).toBeGreaterThan(dialect === "posix" ? 1_800 : 1_500);
  });

  test("every disagreement with tree-sitter is allowlisted", () => {
    const unlisted = [...outcomes[dialect].disagreements.values()].filter(
      (row) => !listed.has(row.command),
    );
    expect(
      unlisted.map(describeRow),
      `segmentsOf and tree-sitter read these ${dialect} commands differently; fix the tokenizer or add an entry to ${path.basename(ALLOWLIST_FILE)} (who is right and why)`,
    ).toEqual([]);
  });

  test("every allowlist entry still disagrees", () => {
    const stale = entries.filter((entry) => !outcomes[dialect].disagreements.has(entry.command));
    expect(
      stale.map((entry) => entry.command),
      `these ${path.basename(ALLOWLIST_FILE)} entries no longer disagree: remove them`,
    ).toEqual([]);
  });

  const shell = SHELLS[dialect];
  // Windows `bash` is Git Bash or the WSL launcher, neither of which runs in an empty
  // environment: the Linux and macOS jobs settle posix.
  const windowsBash = shell === "bash" && process.platform === "win32";
  const present = !windowsBash && onPath(shell);
  if (!present)
    console.log(
      `shell-oracle: ${windowsBash ? "bash on Windows is not used" : `${shell} is not on PATH`}; the real-shell check for ${dialect} is skipped`,
    );

  test.skipIf(!present)(
    `${shell} settles each allowlisted entry it can read, and agrees where both parsers agree`,
    () => {
      const { compared, disagreements } = outcomes[dialect];
      // Every agreeing command the shell can be asked: bash those it can probe, PowerShell those without a variable, sub-expression, block, array or escape. Never a sample: the corpus order and size change, and a sample would surface a miss by luck (#1237).
      const agreeing = compared
        .filter((row) => !disagreements.has(row.command))
        .filter((row) =>
          dialect === "posix" ? bashProbeText(row.command) !== null : !/[$@({,`]/.test(row.command),
        );
      const asked = [
        ...entries.map((entry) => entry.command),
        ...agreeing.map((row) => row.command),
      ];
      const real = dialect === "posix" ? bashArgv(asked) : pwshArgv(asked);

      const contradicted: string[] = [];
      const unsettled: string[] = [];
      const unrecorded: string[] = [];
      for (const entry of entries) {
        const argv = real.get(entry.command);
        const row = disagreements.get(entry.command);
        if (!row || entry.right === "not-shell") continue;
        const verdict = argv ? realVerdict(argv, row.ours, row.theirs) : null;
        const settles = verdict !== null && verdict !== "both";
        const says = `${shell} reads ${JSON.stringify(argv)}: ${verdict}\n${describeRow(row)}`;
        if (entry.settledBy && !settles) unsettled.push(says);
        if (!settles) continue;
        const wrong =
          entry.right === "by-design" ? verdict === "segmentsOf" : entry.right !== verdict;
        if (wrong) contradicted.push(`right: ${entry.right}, but ${says}`);
        else if (!entry.settledBy) unrecorded.push(says);
      }
      const bothWrong = agreeing.flatMap((row) => {
        const argv = real.get(row.command);
        const verdict = argv ? realVerdict(argv, row.ours, row.theirs) : "both";
        return verdict === "both"
          ? []
          : [`${shell} reads ${JSON.stringify(argv)}\n${describeRow(row)}`];
      });

      expect(contradicted, `the allowlist's \`right\` contradicts ${shell}`).toEqual([]);
      expect(unsettled, `\`settledBy: ${shell}\` but ${shell} does not settle it`).toEqual([]);
      expect(bothWrong, `both parsers agree, and ${shell} reads it differently`).toEqual([]);
      // The PowerShell entries were written where pwsh was not installed: a machine
      // with pwsh lists what to record instead of failing on it.
      if (dialect === "powershell" && unrecorded.length)
        console.log(`shell-oracle: record settledBy: pwsh on\n${unrecorded.join("\n")}`);
      else expect(unrecorded, `${shell} settles these: record \`settledBy: ${shell}\``).toEqual([]);
    },
    dialect === "posix" ? spawnHeavyTimeout() : modelTimeout(),
  );
});
