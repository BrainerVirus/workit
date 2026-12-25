// `workit init`: the only verbs that load ink/react do it here, lazily. With
// --yes there is no wizard: the `workit` command and every coding agent found,
// with default settings, for a script or a shell without a terminal.
import { detectHosts } from "../admin/detect-hosts";
import { type HostId } from "../admin/host-install";
import { agentSessionVar } from "../admin/host-permissions";
import { emit, fail, type Io } from "../output";
import { createStyle } from "../style";
import { applyInitCli, cliRows, planInitCli } from "../upgrade/init-cli";
import { type UpgradeDeps } from "../upgrade/shared";
import { run as installHosts } from "./install";

const USAGE = "workit init [--no-cli] [--yes]";

const setUp = async (argv: readonly string[], io: Io, deps: UpgradeDeps): Promise<number> => {
  const command = ["workit", "init", ...argv].join(" ");
  const agent = agentSessionVar(io.env);
  if (agent) {
    io.stderr(
      `workit: an agent cannot run this (${agent} is set): hand the user \`${command}\` to run in their own terminal\n`,
    );
    return 3;
  }
  const style = createStyle({ stream: io.terminals?.stdout, env: io.env });
  const own = { env: io.env, ...deps };
  const cli = argv.includes("--no-cli") ? null : planInitCli(own);
  let failed = false;
  if (cli) {
    io.stdout(`${cli.line}\n`);
    const outcome = await applyInitCli(cli, own);
    failed = outcome.status === "failed";
    for (const row of cliRows(outcome, cli.linked, style)) io.stdout(`${row}\n`);
  }
  const found = Object.entries(detectHosts({ env: io.env })).flatMap(([host, { detected }]) =>
    detected ? [host as HostId] : [],
  );
  if (!found.length) {
    io.stdout("No coding agent found. Install one, then run `workit init` again.\n");
    return failed ? 1 : 0;
  }
  const code = await installHosts([`--hosts=${found.join(",")}`, "--yes"], io);
  return failed ? 1 : code;
};

export async function run(argv: string[], io: Io, deps: UpgradeDeps = {}): Promise<number> {
  if (io.json)
    return emit(
      io,
      fail("invalid_input", "workit init has no --json output", {
        unblock: "run `workit init` without --json",
      }),
    );
  const unknown = argv.find((arg) => arg !== "--yes" && arg !== "--no-cli");
  if (unknown)
    return emit(io, fail("invalid_input", `unknown argument ${unknown}`, { unblock: USAGE }));
  if (argv.includes("--yes")) return setUp(argv, io, deps);
  const { runInit } = await import("../index");
  await runInit({ withCli: !argv.includes("--no-cli") });
  return 0;
}
