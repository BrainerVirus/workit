// `workit git merge [<base>] | --continue | --abort`: bring the freshly fetched
// base into the current branch with a merge, through the repository's hooks
// (#1200). A conflict stops with the merge in progress and lists the paths;
// --continue commits the resolution (linted message, session trailer) and
// --abort restores the branch. The engine lives in core (git/merge-in.ts).
import {
  abortMerge,
  continueMerge,
  mergeIn,
  type MergeInOutcome,
} from "@workit-dev/core/src/git/merge-in";
import { ownMergeLine } from "@workit-dev/core/src/core/changelog-merge";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { emit, ok, type Io } from "../output";
import { forgeFail, parseFlags, usage } from "./forge-common";
import { ensureImplicitTask } from "./implicit-task";

const MERGE_USAGE =
  "workit git merge [<base>] [-m <msg>] [--trailer <key: value>]… | --continue [-m <msg>] [--trailer <key: value>]… | --abort [--json]";

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "(none)");

const lines = (data: MergeInOutcome): string[] => {
  if (data.result === "up-to-date")
    return [`${data.branch} already contains ${data.base} (${short(data.baseSha)})`];
  const head =
    data.result === "fast-forward"
      ? `fast-forwarded ${data.branch} to ${data.base} (${short(data.baseSha)}): ${short(data.previous)} -> ${short(data.head)}`
      : `merged ${data.base} (${short(data.baseSha)}) into ${data.branch}: ${short(data.head)} ${data.commit?.message.split("\n", 1)[0] ?? ""}`.trimEnd();
  return [
    head,
    ...(data.changelogOwn?.length ? [ownMergeLine(data.changelogOwn)] : []),
    ...(data.commit?.notes ?? []).map((note) => `note: ${note}`),
    ...(data.commit && "error" in data.commit.recorded
      ? [`ledger: not recorded (${data.commit.recorded.error})`]
      : []),
    ...(data.next ? [`next: ${data.next}`] : []),
  ];
};

/** `-m <msg>` / `-m<msg>` as `--message`, so parseFlags reads it. */
const normalized = (argv: readonly string[]): string[] =>
  argv.flatMap((arg) =>
    arg === "-m" ? ["--message"] : /^-m./u.test(arg) ? [`--message=${arg.slice(2)}`] : [arg],
  );

/** `workit git merge` after git.ts picked the subcommand. */
export async function merge(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(normalized(argv), {
    continue: "boolean",
    abort: "boolean",
    message: "value",
    trailer: "list",
  });
  if (typeof flags === "string") return usage(io, flags, MERGE_USAGE);
  const resume = flags.booleans.has("continue");
  const abort = flags.booleans.has("abort");
  const [base, ...extra] = flags.positionals;
  if (resume && abort) return usage(io, "pass --continue or --abort, not both", MERGE_USAGE);
  if (extra.length || ((resume || abort) && base !== undefined) || base?.startsWith("-"))
    return usage(
      io,
      `unexpected argument ${extra[0] ?? base} (workit merges one base into the current branch: workit git merge <base>)`,
      MERGE_USAGE,
    );
  if (abort) {
    if (flags.values.message !== undefined || flags.lists.trailer)
      return usage(io, "--abort takes no -m or --trailer", MERGE_USAGE);
    const result = abortMerge(io.cwd);
    if (!result.ok) return forgeFail(io, result);
    return emit(io, ok(result.data), (data) => [
      `aborted the merge; ${data.branch ?? "HEAD"} is back at ${short(data.head)}`,
    ]);
  }
  const options = {
    message: flags.values.message ?? null,
    trailers: flags.lists.trailer ?? [],
    actor: actorFromEnv(io.env),
    env: io.env,
  };
  const result = resume ? continueMerge(io.cwd, options) : mergeIn(io.cwd, base ?? null, options);
  if (!result.ok)
    return forgeFail(
      io,
      result,
      "conflicts" in result ? { reason: "merge_conflict", conflicts: result.conflicts } : undefined,
    );
  if (result.data.commit) await ensureImplicitTask(io);
  return emit(io, ok(result.data), lines);
}
