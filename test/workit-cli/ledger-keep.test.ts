// #835: `workit ledger decision … --keep <branch:|worktree:|proc:>` records
// the user's keep. A proc: keep marks the registry row with the decision id
// (core/procs.ts keepProc); one naming no registered process is refused
// before anything is recorded.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { managedWorktreeRoot, trashWorktree } from "@/packages/workit-core/src/core/cleanup";
import { openProcs } from "@/packages/workit-core/src/core/procs";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { readProc, upsertProc } from "@/packages/workit-core/src/store/threads/procs";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const world = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-keep-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_SESSION_ID: "lead-1",
  };
  return { repo, env };
};

const run = async (cwd: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  return { code, stdout, json: () => JSON.parse(stdout) };
};

const decisions = (cwd: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === "decision");
};

test("Given --keep for a branch, a worktree and a registered process, Then the decision lists them and the process row is kept by that decision", async () => {
  const { repo, env } = world();
  const store = openProcs(env);
  try {
    upsertProc(store, "pk0001", () => ({
      cwd: repo,
      cmd: "bun run dev",
      kind: "server",
      startedAt: new Date().toISOString(),
    }));
  } finally {
    store.close();
  }
  const result = await run(repo, env, [
    "ledger",
    "decision",
    "keep the demo",
    "--why",
    "the user: keep the demo up until Friday",
    "--keep",
    "branch:feature/demo",
    "--keep",
    "worktree:../demo-wt",
    "--keep",
    "proc:pk0001",
  ]);
  expect(result.code, result.stdout).toBe(0);
  const [row] = decisions(repo);
  expect(row.keep).toEqual([
    "branch:feature/demo",
    `worktree:${path.resolve(repo, "../demo-wt")}`,
    "proc:pk0001",
  ]);
  expect(result.stdout).toContain(`keep proc:pk0001: cleanup leaves it (decision ${row.id})`);
  const after = openProcs(env);
  try {
    expect(readProc(after, "pk0001")).toMatchObject({ keep: true, keepRef: `decision ${row.id}` });
  } finally {
    after.close();
  }
  const listed = await run(repo, env, ["ledger", "list", "--type", "decision"]);
  expect(listed.stdout).toContain("keep: branch:feature/demo");
});

test("Given --keep naming no registered process, Then the decision is refused and nothing is recorded", async () => {
  const { repo, env } = world();
  const result = await run(repo, env, [
    "ledger",
    "decision",
    "keep it",
    "--why",
    "the user said so",
    "--keep",
    "proc:nope",
    "--json",
  ]);
  expect(result.code).not.toBe(0);
  expect(result.json().error).toBe("--keep proc:nope: no such registered process");
  expect(decisions(repo)).toEqual([]);
});

test("Given a proc: keep, When a later decision supersedes it, Then the registry no longer keeps the process; one kept again stays kept", async () => {
  const { repo, env } = world();
  const store = openProcs(env);
  try {
    for (const id of ["pk0101", "pk0102"])
      upsertProc(store, id, () => ({
        cwd: repo,
        cmd: "bun run dev",
        kind: "server",
        startedAt: new Date().toISOString(),
      }));
  } finally {
    store.close();
  }
  const first = await run(repo, env, [
    "ledger",
    "decision",
    "keep both",
    "--why",
    "the user: keep both servers",
    "--keep",
    "proc:pk0101",
    "--keep",
    "proc:pk0102",
    "--json",
  ]);
  expect(first.code, first.stdout).toBe(0);
  const keptId = first.json().data.id;
  const second = await run(repo, env, [
    "ledger",
    "decision",
    "keep only the api",
    "--why",
    "the user: the web one can go",
    "--keep",
    "proc:pk0102",
    "--supersedes",
    keptId,
  ]);
  expect(second.code, second.stdout).toBe(0);
  expect(second.stdout).toContain(`proc:pk0101 is no longer kept (decision ${keptId} superseded)`);
  const after = openProcs(env);
  try {
    expect(readProc(after, "pk0101")).toMatchObject({ keep: false, keepRef: null });
    expect(readProc(after, "pk0102")?.keep).toBe(true);
  } finally {
    after.close();
  }
});

test("Given two decisions keeping one process, When the later one is superseded, Then the keep moves back to the earlier decision instead of being lifted", async () => {
  const { repo, env } = world();
  const store = openProcs(env);
  try {
    upsertProc(store, "pk0201", () => ({
      cwd: repo,
      cmd: "bun run dev",
      kind: "server",
      startedAt: new Date().toISOString(),
    }));
  } finally {
    store.close();
  }
  const decide = async (what: string, ...extra: string[]) => {
    const result = await run(repo, env, [
      "ledger",
      "decision",
      what,
      "--why",
      "the user said so",
      ...extra,
      "--json",
    ]);
    expect(result.code, result.stdout).toBe(0);
    return String(result.json().data.id);
  };
  const first = await decide("keep the server for the demo", "--keep", "proc:pk0201");
  const second = await decide("keep it for the review too", "--keep", "proc:pk0201");
  const keepRef = () => {
    const read = openProcs(env);
    try {
      return readProc(read, "pk0201");
    } finally {
      read.close();
    }
  };
  expect(keepRef()).toMatchObject({ keep: true, keepRef: `decision ${second}` });
  await decide("the review is done", "--supersedes", second);
  expect(keepRef()).toMatchObject({ keep: true, keepRef: `decision ${first}` });
  await decide("the demo is done", "--supersedes", first);
  expect(keepRef()).toMatchObject({ keep: false, keepRef: null });
});

/** feature/x's worktree, merged and moved to the trash. */
const trashedSlice = () => {
  const { repo, env } = world();
  const git = (...args: string[]) => {
    const out = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 30_000 });
    if (out.status !== 0) throw new Error(out.stderr);
    return out.stdout.trim();
  };
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const dir = path.join(managedWorktreeRoot(env), "repo", "x");
  mkdirSync(path.dirname(dir), { recursive: true });
  git("worktree", "add", "-q", "-b", "feature/x", dir);
  const head = git("rev-parse", "HEAD");
  expect(trashWorktree(repo, dir, "feature/x", head)).toHaveProperty("trashed");
  git("branch", "-q", "-D", "feature/x");
  const record = path.join(repo, ".git", "worktrees", "x", "workit-trashed.json");
  const keep = (value: string) =>
    run(repo, env, [
      "ledger",
      "decision",
      "keep x",
      "--why",
      "the user: keep x",
      "--keep",
      value,
      "--json",
    ]);
  return { repo, env, dir, head, record, keep };
};

test("Given a worktree in the trash and no purge running, When the user keeps it, Then the decision is recorded", async () => {
  const { repo, dir, keep } = trashedSlice();
  const result = await keep(`worktree:${dir}`);
  expect(result.code, result.stdout).toBe(0);
  const [row] = decisions(repo);
  expect(row.keep).toEqual([`worktree:${dir}`]);
  expect(result.json().data.id).toBe(row.id);
});

for (const kind of ["worktree", "branch"] as const)
  test(`Given a purge that has begun to delete a trashed worktree, When a ${kind} keep of it comes, Then the command exits 3, says that it came too late, names the commit and records nothing`, async () => {
    const { repo, dir, head, record, keep } = trashedSlice();
    const text = readFileSync(record, "utf8");
    writeFileSync(record, text.replace('"purging":false', '"purging":true'));
    expect(readFileSync(record, "utf8")).not.toBe(text);
    const result = await keep(kind === "worktree" ? `worktree:${dir}` : "branch:feature/x");
    expect(result.code).toBe(3);
    const { error } = result.json();
    expect(error).toStartWith("the keep came too late, nothing was recorded: ");
    expect(error).toEndWith(
      `its deletion has begun; its commit is ${head} (git branch <name> ${head})`,
    );
    expect(decisions(repo)).toEqual([]);
  });

test("Given keeps of the same items recorded by several processes at once and no cleanup running, Then each one is recorded", async () => {
  const { repo, env, dir } = trashedSlice();
  const cli = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
  const sets = [
    ["branch:feature/x"],
    [`worktree:${dir}`],
    ["branch:feature/x", "branch:feature/y"],
    ["branch:feature/y", "branch:feature/x"],
  ];
  for (let round = 0; round < 5; round++) {
    const out = await Promise.all(
      [...sets, ...sets].map(async (values) => {
        const argv = ["ledger", "decision", "k", "--why", "the user", "--json"];
        const child = Bun.spawn(
          [process.execPath, cli, ...argv, ...values.flatMap((value) => ["--keep", value])],
          { cwd: repo, env, stdout: "pipe", stderr: "ignore" },
        );
        const text = await new Response(child.stdout).text();
        return { code: await child.exited, text };
      }),
    );
    for (const { code, text } of out) expect(code, text).toBe(0);
  }
  expect(decisions(repo)).toHaveLength(40);
}, 60_000);

test("Given a keep of a branch and a worktree that are not there, Then it is recorded and the output says that nothing by that name is here; one in the trash is here", async () => {
  const { repo, env, dir } = trashedSlice();
  const gone = path.join(repo, "nowhere");
  const argv = ["ledger", "decision", "k", "--why", "the user"];
  const values = ["branch:feature/nope", `worktree:${gone}`, `worktree:${dir}`, "branch:feature/x"];
  const keeps = values.flatMap((value) => ["--keep", value]);
  const text = await run(repo, env, [...argv, ...keeps]);
  expect(text.code, text.stdout).toBe(0);
  const lines = text.stdout.split("\n").filter((line) => line.includes("nothing by that name"));
  expect(lines).toEqual([
    "branch:feature/nope: nothing by that name is here now; the keep holds once there is",
    `worktree:${gone}: nothing by that name is here now; the keep holds once there is`,
  ]);
  const json = await run(repo, env, [...argv, ...keeps, "--json"]);
  expect(json.json().data.absent).toEqual(["branch:feature/nope", `worktree:${gone}`]);
  expect(decisions(repo)).toHaveLength(2);
});
