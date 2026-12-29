// `workit git sync [<remote>]` (#1428): fast-forward the current branch
// (including a protected branch like `main`) to its freshly fetched remote
// (`--ff-only`). The engine lives in core (git/sync.ts).
import { gitSync, type SyncOutcome } from "@workit-dev/core/src/git/sync";
import { emit, ok, type Io } from "../output";
import { forgeFail, parseFlags, usage } from "./forge-common";

const SYNC_USAGE = "workit git sync [<remote>] [--json]";

const short = (sha: string): string => sha.slice(0, 12);

const lines = (data: SyncOutcome): string[] => [
  data.result === "up-to-date"
    ? `${data.branch} is already up to date with ${data.target} (${short(data.head)})`
    : `fast-forwarded ${data.branch} to ${data.target} (${short(data.targetSha)}): ${short(data.previous)} -> ${short(data.head)}`,
];

/** `workit git sync` after git.ts picked the subcommand. */
export function sync(argv: string[], io: Io): number {
  const flags = parseFlags(argv, {});
  if (typeof flags === "string") return usage(io, flags, SYNC_USAGE);
  const [remote, ...extra] = flags.positionals;
  if (extra.length || remote?.startsWith("-"))
    return usage(
      io,
      `unexpected argument ${extra[0] ?? remote} (workit git sync fast-forwards the current branch to its remote)`,
      SYNC_USAGE,
    );
  const result = gitSync(io.cwd, remote ?? null);
  if (!result.ok) return forgeFail(io, result);
  return emit(io, ok(result.data), lines);
}
