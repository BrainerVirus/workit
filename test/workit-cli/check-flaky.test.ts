import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { TaskStore } from "@/packages/workit-core/src/core";
import { readLedger } from "@/packages/workit-core/src/ledger";

// `workit check` on a red test run (#1223): real `bun test` runs whose files
// pass or fail by how often they ran, counted outside the repository.

setDefaultTimeout(60_000);
const BUN = process.execPath;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

/** A repo whose `flaky.test.ts` fails on the runs in `failing` (1-based) beside a green `ok.test.ts`. */
const setup = (failing: number[], options: { changed?: boolean; checks?: object } = {}) => {
  const root = temp("wk-flaky-");
  const counter = path.join(temp("wk-flaky-out-"), "runs");
  const runs = (file: string) =>
    readFileSync(counter, "utf8")
      .split("\n")
      .filter((line) => line === file).length;
  const body = (file: string, fails: number[]) => `import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
test("${file}", () => {
  appendFileSync(${JSON.stringify(counter)}, "${file}\\n");
  const run = readFileSync(${JSON.stringify(counter)}, "utf8").split("\\n").filter((line) => line === "${file}").length;
  if (${JSON.stringify(fails)}.includes(run)) throw new Error("broke on run " + run);
  expect(run).toBeGreaterThan(0);
});
`;
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  mkdirSync(path.join(root, ".workit"));
  writeFileSync(
    path.join(root, ".workit", "checks.json"),
    JSON.stringify({ checks: options.checks ?? { test: [BUN, "test"] } }),
  );
  writeFileSync(path.join(root, "ok.test.ts"), body("ok", []));
  writeFileSync(path.join(root, "flaky.test.ts"), body("flaky", failing));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  if (options.changed) {
    writeFileSync(path.join(root, "flaky.test.ts"), `${body("flaky", failing)}// changed\n`);
    git(root, "commit", "-qam", "change");
  }
  return { root, runs };
};

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-agent", WORKIT_WORKSPACE_ROOT: "", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};
const lastRow = (root: string) => {
  const read = readLedger(root);
  if (!read.ok) throw new Error(read.error);
  return read.value.rows.findLast((row) => row.type === "check");
};

const posix = test.skipIf(process.platform === "win32");

posix(
  "Given a red run whose failing file passes alone, When the check ends, Then it passed, only that file ran again, and the row, the task and the output name it as flaky",
  async () => {
    const { root, runs } = setup([1]);
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(0);
    expect({ flaky: runs("flaky"), ok: runs("ok") }).toEqual({ flaky: 2, ok: 1 });
    expect(checked.stderr).toContain("1 test file failed; rerunning flaky.test.ts");
    expect(checked.stderr).toContain("flaky: flaky.test.ts failed, then passed alone");
    const row = lastRow(root);
    expect(row).toMatchObject({ result: "passed", exitCode: 0, flaky: ["flaky.test.ts"] });
    const tasks = new TaskStore(root).listTasks();
    if (!tasks.ok) throw new Error(tasks.error);
    const observation = tasks.data
      .flatMap((task) => task.evidence)
      .find((entry) => entry.data.observation?.ledgerRowId === row?.id)?.data.observation;
    expect(observation?.logTail[0]).toBe("flaky: flaky.test.ts failed, then passed alone");
    // The stored log keeps the first failure.
    const log = /log: (\S+)/u.exec(checked.stderr)?.[1] ?? "";
    expect(readFileSync(log, "utf8")).toContain("broke on run 1");
    // A reused pass still says what was flaky.
    expect((await run(root, ["check", "test"])).stderr).toContain("flaky: flaky.test.ts");
    expect(lastRow(root)).toMatchObject({ durationMs: null, flaky: ["flaky.test.ts"] });
  },
);

posix(
  "Given a file that fails twice, Then the check fails with the second run's output",
  async () => {
    const { root, runs } = setup([1, 2]);
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(1);
    expect(runs("flaky")).toBe(2);
    expect(checked.stdout).toContain("broke on run 2");
    expect(checked.stdout).not.toContain("broke on run 1");
    expect(lastRow(root)).toMatchObject({ result: "failed", rerun: { result: "failed" } });
    expect(lastRow(root)?.flaky).toBeUndefined();
  },
);

posix("Given a failing file the branch changed, Then one pass alone is not enough", async () => {
  const lucky = setup([1, 3], { changed: true });
  expect((await run(lucky.root, ["check", "test"])).code).toBe(1);
  expect(lucky.runs("flaky")).toBe(3);
  const steady = setup([1], { changed: true });
  expect((await run(steady.root, ["check", "test"])).code).toBe(0);
  expect(steady.runs("flaky")).toBe(3);
});

posix("Given a failing check that is not a test run, Then it runs once", async () => {
  const counter = path.join(temp("wk-flaky-out-"), "lint");
  const script = `require("fs").appendFileSync(${JSON.stringify(counter)}, "x"); console.log("a.ts:1:7: error no-unused-vars"); process.exit(1)`;
  const { root } = setup([], { checks: { lint: [BUN, "-e", script] } });
  const checked = await run(root, ["check", "lint"]);
  expect(checked.code).toBe(1);
  expect(readFileSync(counter, "utf8")).toBe("x");
  expect(checked.stderr).not.toContain("rerun");
});

posix(
  "Given a repository that pins Node 24 with 22 active, Then the check runs on an installed 24 and says so, and without one a failure names the mismatch",
  async () => {
    const node = (bin: string, version: string) => {
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho v${version}\n`);
      chmodSync(path.join(bin, "node"), 0o755);
    };
    const { root } = setup([], {
      checks: { which: ["node", "--version"], red: ["sh", "-c", "exit 3"] },
    });
    writeFileSync(path.join(root, ".node-version"), "24\n");
    const home = temp("wk-flaky-home-");
    node(path.join(home, "active"), "22.23.4");
    const env = {
      HOME: home,
      PATH: `${path.join(home, "active")}:${process.env.PATH}`,
      FNM_DIR: path.join(home, "fnm"),
      XDG_DATA_HOME: "",
      NVM_DIR: "",
      VOLTA_HOME: "",
      MISE_DATA_DIR: "",
      ASDF_DATA_DIR: "",
    };
    const missing = await run(root, ["check", "red"], env);
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain("ran on Node 22.23.4, but .node-version pins 24");

    node(path.join(home, "fnm", "node-versions", "v24.9.0", "installation", "bin"), "24.9.0");
    const switched = await run(root, ["check", "which"], env);
    expect(switched.stdout).toContain("v24.9.0");
    expect(switched.stderr).toContain("running on Node 24.9.0: .node-version pins 24");
    expect(lastRow(root)).toMatchObject({ node: { active: "22.23.4", ran: "24.9.0" } });
  },
);
