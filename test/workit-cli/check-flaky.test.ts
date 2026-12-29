import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { TaskStore } from "@/packages/workit-core/src/core";
import { localCheckRows } from "@/packages/workit-core/src/core/policy/check-evidence";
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
const setup = (failing: number[], checks: object = { test: [BUN, "test"] }) => {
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
  writeFileSync(path.join(root, ".workit", "checks.json"), JSON.stringify({ checks }));
  writeFileSync(path.join(root, "ok.test.ts"), body("ok", []));
  writeFileSync(path.join(root, "flaky.test.ts"), body("flaky", failing));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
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
const checkRows = (root: string) => {
  const read = readLedger(root);
  if (!read.ok) throw new Error(read.error);
  return read.value.rows.filter((row) => row.type === "check");
};

const posix = test.skipIf(process.platform === "win32");

posix(
  "Given a red run whose failing file passes alone, When the check ends, Then it still failed, and the last line names the file as likely flaky and leaves it to CI",
  async () => {
    const { root, runs } = setup([1]);
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(1);
    expect({ flaky: runs("flaky"), ok: runs("ok") }).toEqual({ flaky: 2, ok: 1 });
    expect(checked.stdout).toContain("broke on run 1");
    expect(checked.stderr).toEndWith(
      "workit: likely flaky: flaky.test.ts passed when run alone\nworkit: the check still failed. Do not rerun the suite: push, and let CI decide (without CI, rerun it)\nworkit: error: check did not pass (failed, exit 1)\n",
    );
    expect(checked.stderr).not.toContain("passed, exit 0");
  },
);

posix(
  "Given a check whose only failure looks flaky, When evidence, gates and reuse read it, Then none of them counts a pass",
  async () => {
    // Bun groups its output by file on GitHub Actions.
    const { root, runs } = setup([1, 3]);
    const json = await run(root, ["check", "test", "--json"], { GITHUB_ACTIONS: "true" });
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      code: "failed",
      data: { exitCode: 1, flaky: ["flaky.test.ts"] },
    });
    const [row] = checkRows(root);
    expect(row).toMatchObject({ result: "failed", exitCode: 1, flaky: ["flaky.test.ts"] });
    expect(localCheckRows([row])).toMatchObject([{ name: "test", passed: false }]);
    const tasks = new TaskStore(root).listTasks();
    if (!tasks.ok) throw new Error(tasks.error);
    const evidence = tasks.data
      .flatMap((task) => task.evidence)
      .find((entry) => entry.data.observation?.ledgerRowId === row?.id)?.data;
    expect(evidence).toMatchObject({ result: "failed", observation: { exitCode: 1 } });
    expect(evidence?.observation?.logTail[0]).toStartWith("likely flaky: flaky.test.ts");
    // The same clean tree runs again instead of reusing that run.
    expect((await run(root, ["check", "test"])).code).toBe(1);
    expect({ flaky: runs("flaky"), ok: runs("ok") }).toEqual({ flaky: 4, ok: 2 });
  },
);

posix(
  "Given a file that fails alone too, Then the check fails with the short output of that rerun",
  async () => {
    const { root, runs } = setup([1, 2]);
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(1);
    expect(runs("flaky")).toBe(2);
    expect(checked.stdout).toContain("broke on run 2");
    expect(checked.stdout).not.toContain("broke on run 1");
    expect(checked.stderr).toContain("flaky.test.ts fails alone too");
    expect(checked.stderr).not.toContain("likely flaky");
    expect(checkRows(root)[0]?.flaky).toBeUndefined();
    // The stored log keeps both.
    const log = /log: (\S+)/u.exec(checked.stderr)?.[1] ?? "";
    expect(readFileSync(log, "utf8")).toMatch(/broke on run 1[^]*broke on run 2/u);
  },
);

posix("Given a failing check that is not a test run, Then it runs once", async () => {
  const counter = path.join(temp("wk-flaky-out-"), "lint");
  const script = `require("fs").appendFileSync(${JSON.stringify(counter)}, "x"); console.log("a.ts:1:7: error no-unused-vars"); process.exit(1)`;
  const { root } = setup([], { lint: [BUN, "-e", script] });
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
    const { root } = setup([], { which: ["node", "--version"], red: ["sh", "-c", "exit 3"] });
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
    expect(checkRows(root).at(-1)).toMatchObject({ node: { active: "22.23.4", ran: "24.9.0" } });
  },
);

posix(
  "Given a check that switches to another branch and switches back while running, When it finishes, Then HEAD reflog movement marks modifiedWorktree and dirty so it is not clean evidence",
  async () => {
    const { root } = setup([], {
      bounce: ["sh", "-c", "git switch -q main && git switch -q feature/x"],
    });
    const checked = await run(root, ["check", "bounce"]);
    expect(checked.code).toBe(0);
    expect(checked.stderr).toContain("HEAD moved while check bounce ran");
    expect(checked.stderr).toContain("not evidence for the current tree");
    expect(checkRows(root).at(-1)).toMatchObject({
      result: "passed",
      modifiedWorktree: true,
      dirty: true,
    });
  },
);

posix(
  "Given a flaky rerun whose worktree changed during the run, When the check ends, Then stderr does not print contradicting Do-not-rerun advice",
  async () => {
    const { root } = setup([], { test: [BUN, "test"] });
    const counter = path.join(temp("wk-flaky-out-"), "dirty-runs");
    writeFileSync(
      path.join(root, "flaky.test.ts"),
      `import { expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
test("flaky", () => {
  appendFileSync(${JSON.stringify(counter)}, "1\\n");
  const count = readFileSync(${JSON.stringify(counter)}, "utf8").trim().split("\\n").length;
  writeFileSync("generated.tmp", "run " + count + "\\n");
  if (count === 1) throw new Error("broke on run 1");
  expect(count).toBe(2);
});
`,
    );
    git(root, "add", "flaky.test.ts");
    git(root, "commit", "-qm", "flaky writes file");
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(1);
    expect(checked.stderr).toContain("the worktree changed while check test ran");
    expect(checked.stderr).toContain("does not prove it is flaky");
    expect(checked.stderr).not.toContain("Do not rerun the suite");
  },
);

posix(
  "Given a failing Bun snapshot test with no snapshot file yet, When the CI=true rerun runs, Then no header-only snapshot file is left behind",
  async () => {
    const { root } = setup([], { test: [BUN, "test"] });
    const counter = path.join(temp("wk-flaky-out-"), "snap-runs");
    writeFileSync(
      path.join(root, "flaky.test.ts"),
      `import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
test("snap", () => {
  appendFileSync(${JSON.stringify(counter)}, "1\\n");
  const count = readFileSync(${JSON.stringify(counter)}, "utf8").trim().split("\\n").length;
  if (count === 1) throw new Error("failed before snapshot");
  expect({ ok: true }).toMatchSnapshot();
});
`,
    );
    git(root, "add", "flaky.test.ts");
    git(root, "commit", "-qm", "snapshot test");
    const checked = await run(root, ["check", "test"]);
    expect(checked.code).toBe(1);
    expect(existsSync(path.join(root, "__snapshots__", "flaky.test.ts.snap"))).toBe(false);
    expect(existsSync(path.join(root, "__snapshots__"))).toBe(false);
  },
);
