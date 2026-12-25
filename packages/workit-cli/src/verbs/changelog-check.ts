// `workit changelog check [--fix]`: an entry under a release that did not ship
// it, one that a release shipped and the file lost, or that [Unreleased] still has. Local only: the
// file and the repo's tags. Exit 1 when something is wrong or cannot be checked.
import {
  findingLine,
  runChangelogCheck,
  type ChangelogFinding,
} from "@workit-dev/core/src/core/changelog-check";
import { emit, fail, ok, type Io } from "../output";
import { parseFlags, usage } from "./forge-common";

const CHECK_USAGE = "workit changelog check [--fix] [--path CHANGELOG.md] [--tag-prefix <prefix>]";

const mendedLine = (file: string, { title, version, belongs }: ChangelogFinding): string =>
  `${file}: moved "${title}" from [${version}] to [${belongs ?? "Unreleased"}]`;

export function runCheck(argv: string[], io: Io): number {
  const flags = parseFlags(argv, { path: "value", "tag-prefix": "value", fix: "boolean" });
  if (typeof flags === "string") return usage(io, flags, CHECK_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, CHECK_USAGE);
  const run = runChangelogCheck({
    cwd: io.cwd,
    fix: flags.booleans.has("fix"),
    ...(flags.values.path ? { path: flags.values.path } : {}),
    ...(flags.values["tag-prefix"] ? { tagPrefix: flags.values["tag-prefix"] } : {}),
  });
  if (!run.ok)
    return emit(
      io,
      fail(run.code === "not_found" ? "not_found" : "failed", run.error, { unblock: run.unblock }),
    );
  const { path, tagPrefix, tags, findings, mended, accepted } = run;
  const mendedLines = mended.map((one) => mendedLine(path, one));
  if (findings.length) {
    if (!io.json) for (const line of mendedLines) io.stdout(`${line}\n`);
    return emit(
      io,
      fail("failed", findings.map((one) => findingLine(path, one)).join("\n"), {
        data: { path, tagPrefix, tags, findings, mended, accepted },
        ...(findings.some((one) => one.certain)
          ? { unblock: "workit changelog check --fix  # then commit the changelog" }
          : {}),
      }),
    );
  }
  const corrected = accepted
    .map(({ version, added, gone }) => `[${version}] (${added} new, ${gone} gone)`)
    .join(", ");
  return emit(io, ok({ path, tagPrefix, tags, findings, mended, accepted }), () => [
    ...(mended.length
      ? mendedLines
      : [
          `${path}: every ${corrected ? "other " : ""}released entry is in its release (${tags} ${tagPrefix}* tags read)`,
        ]),
    ...(corrected ? [`accepted as corrected: ${corrected}`] : []),
  ]);
}
