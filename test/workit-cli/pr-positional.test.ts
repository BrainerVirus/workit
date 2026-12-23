import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  replyError,
  type ForgeRepo,
} from "@/test/shared/helpers/forge-replay";

// #1173: `pr <verb> <N>` is `--pr N`, as gh takes it, and an argument nothing
// takes names the nearest one that is.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-positional-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** A checkout whose own PR is #12, on a forge that knows no other PR. */
const setup = () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { merge: true },
        },
      ],
    }),
  );
  const missing = replyError("gh: Not Found (HTTP 404)");
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "graphql find": fixture("github/find-pr.json"),
      "graphql status": missing,
      "GET repos/o/r/pulls/4": missing,
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  const run = async (argv: readonly string[]) => {
    let stdout = "";
    const code = await main(["pr", ...argv, "--json"], {
      cwd: repo.cwd,
      env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
      stdout: (text) => void (stdout += text),
      stderr: () => {},
    });
    return { code, error: String(JSON.parse(stdout).error) };
  };
  return { run, calls: runner.calls };
};

test("Given pr <verb> 4, Then each verb acts on #4, not on the checkout's own PR", async () => {
  for (const argv of [
    ["merge", "4"],
    ["merge", "#4", "--squash"],
    ["merge", "4", "--pr", "4"],
    ["status", "4"],
    ["threads", "4"],
    ["ready", "4"],
    ["edit", "4", "--add-label", "x"],
    ["reply", "4", "--thread", "T", "--resolve"],
  ]) {
    const { run, calls } = setup();
    const result = await run(argv);
    const asked = calls.flatMap((call) =>
      call.op === "status" ? [call.vars.number] : (/pulls\/(\d+)$/u.exec(call.endpoint)?.[1] ?? []),
    );
    expect(new Set(asked), `${argv.join(" ")}: ${result.error}`).toEqual(new Set(["4"]));
    expect(calls.some((call) => call.op === "find")).toBe(false);
  }
});

test("Given two different PR numbers, Then the call is refused and the forge is never asked", async () => {
  for (const argv of [
    ["merge", "4", "5"],
    ["merge", "4", "--pr", "5"],
    ["merge", "--pr", "4", "--pr=5"],
    ["status", "4", "--branch", "feature/x"],
  ]) {
    const { run, calls } = setup();
    expect((await run(argv)).code, argv.join(" ")).toBe(2);
    expect(calls).toEqual([]);
  }
});

test("Given an unknown argument, method or subcommand, Then the answer names the nearest valid one", async () => {
  const { run } = setup();
  for (const [argv, near] of [
    [["merge", "sqaush"], "did you mean --squash?"],
    [["merge", "--method", "sqush"], "did you mean squash?"],
    [["stauts"], "did you mean status?"],
  ] as const) {
    const result = await run(argv);
    expect(result.code, argv.join(" ")).toBe(2);
    expect(result.error).toContain(near);
  }
});
