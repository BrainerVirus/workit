// `workit changelog check [--fix]`: an entry under a release that did not ship
// it, one that a release shipped and the file lost, or that [Unreleased] still has. Local only: the
// file and the repo's tags. While a merge or a rebase is stopped on the
// changelog, it is compared with the two sides of that instead. Exit 1 when something is wrong or cannot be checked.
import path from "node:path";
import {
  findingLine,
  runChangelogCheck,
  type ChangelogFinding,
} from "@workit-dev/core/src/core/changelog-check";
import {
  checkAgainstSides,
  mendCommand,
  sideFindingLine,
  stoppedChangelogs,
  type SideCheck,
} from "@workit-dev/core/src/core/changelog-sides";
import { restackStopped } from "@workit-dev/core/src/stack";
import { emit, fail, ok, type Io } from "../output";
import { parseFlags, usage } from "./forge-common";

const CHECK_USAGE = "workit changelog check [--fix] [--path CHANGELOG.md] [--tag-prefix <prefix>]";

const mendedLine = (file: string, { title, version, belongs }: ChangelogFinding): string =>
  `${file}: moved "${title}" from [${version}] to [${belongs ?? "Unreleased"}]`;

/** The command that ends the operation in progress; it works in a shell without an editor. */
const goOn = (cwd: string, operation: string): string => {
  if (operation === "merge") return "workit git merge --continue";
  if (operation === "rebase" && restackStopped(cwd)) return "workit stack sync";
  return `git -c core.editor=true ${operation} --continue`;
};

function reportSides(io: Io, file: string, check: SideCheck, fix: boolean): number {
  const { operation, findings, marked, mended, mendable } = check;
  const data = { path: file, against: operation, findings, mended };
  const said = findings.map((one) => sideFindingLine(file, one));
  if (!check.ok)
    return emit(
      io,
      fail(
        "failed",
        [...(marked ? [`${file} still holds conflict markers`] : []), ...said].join("\n") ||
          `${file} could not be staged`,
        {
          data,
          unblock:
            mendable && !fix
              ? `workit changelog check --fix${file === "CHANGELOG.md" ? "" : ` --path ${file}`}`
              : `mend ${file} by hand, then: workit changelog check --fix${file === "CHANGELOG.md" ? "" : ` --path ${file}`}`,
        },
      ),
    );
  const other = stoppedChangelogs(io.cwd).find((one) => one.mendable);
  const next = other ? mendCommand(io.cwd, other.file) : goOn(io.cwd, operation);
  return emit(io, ok({ ...data, next }), () => [
    ...(mended
      ? [
          `${file}: mended and staged; every entry is where a side of the ${operation} has it`,
          ...said.map((line) => `was: ${line}`),
        ]
      : [`${file}: every entry is where a side of the ${operation} in progress has it`]),
    `next: ${next}`,
  ]);
}

export function runCheck(argv: string[], io: Io): number {
  const flags = parseFlags(argv, { path: "value", "tag-prefix": "value", fix: "boolean" });
  if (typeof flags === "string") return usage(io, flags, CHECK_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, CHECK_USAGE);
  const file = flags.values.path ?? "CHANGELOG.md";
  const fix = flags.booleans.has("fix");
  const sides = checkAgainstSides(io.cwd, path.resolve(io.cwd, file), fix);
  if (sides) return reportSides(io, file, sides, fix);
  const run = runChangelogCheck({
    cwd: io.cwd,
    fix,
    ...(flags.values.path ? { path: flags.values.path } : {}),
    ...(flags.values["tag-prefix"] ? { tagPrefix: flags.values["tag-prefix"] } : {}),
  });
  if (!run.ok)
    return emit(
      io,
      fail(run.code === "not_found" ? "not_found" : "failed", run.error, { unblock: run.unblock }),
    );
  const { path: checked, tagPrefix, tags, findings, mended, accepted } = run;
  const mendedLines = mended.map((one) => mendedLine(checked, one));
  if (findings.length) {
    if (!io.json) for (const line of mendedLines) io.stdout(`${line}\n`);
    return emit(
      io,
      fail("failed", findings.map((one) => findingLine(checked, one)).join("\n"), {
        data: { path: checked, tagPrefix, tags, findings, mended, accepted },
        ...(findings.some((one) => one.certain)
          ? { unblock: "workit changelog check --fix  # then commit the changelog" }
          : {}),
      }),
    );
  }
  const corrected = accepted
    .map(({ version, added, gone }) => `[${version}] (${added} new, ${gone} gone)`)
    .join(", ");
  return emit(io, ok({ path: checked, tagPrefix, tags, findings, mended, accepted }), () => [
    ...(mended.length
      ? mendedLines
      : [
          `${checked}: every ${corrected ? "other " : ""}released entry is in its release (${tags} ${tagPrefix}* tags read)`,
        ]),
    ...(corrected ? [`accepted as corrected: ${corrected}`] : []),
  ]);
}
