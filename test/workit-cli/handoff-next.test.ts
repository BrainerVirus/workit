// The step a session recorded with `--next` is the headline of the next
// `workit handoff` (and of the `sessions continue-in` brief); the computed
// gate command follows under `gates:`.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendObserved, type HandoffBrief } from "@/packages/workit-core/src/ledger";

setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

const commit = (root: string, file: string): void => {
  writeFileSync(path.join(root, file), `${file}\n`);
  git(root, "add", ".");
  git(root, "commit", "-qm", file);
};

const init = (root: string): void => {
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  commit(root, "a.txt");
  git(root, "checkout", "-qb", "feature/x");
};

/** main with one commit, feature/x with one of its own, checked out. */
const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-handoff-next-"));
  dirs.push(root);
  init(root);
  commit(root, "x.txt");
  return root;
};

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  const code = await main(argv, {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-reader", ...env },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  return stdout;
};

const record = (cwd: string, session: string, ...args: string[]) =>
  run(cwd, ["handoff", "--record", ...args], { WORKIT_SESSION_ID: session });

const line = (stdout: string, label: string): string | undefined =>
  stdout.split("\n").find((entry) => entry.startsWith(label));

const brief = async (cwd: string): Promise<HandoffBrief> =>
  JSON.parse(await run(cwd, ["handoff", "--json"])).data;

const merged = (cwd: string, row: Record<string, unknown> & { type: string }): void => {
  const result = appendObserved(cwd, {
    branch: "feature/x",
    pr: 7,
    actor: { host: "cli", session: null, agentId: null },
    ...row,
  });
  expect(result.ok).toBe(true);
};

test("G a recorded --next, W a later handoff runs, T it is the first next: line with its age, and the gate command follows under gates:", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "finish the header row", "--note", "half done");
  const lines = (await run(root, ["handoff"])).split("\n");
  const next = lines.findIndex((entry) => entry.startsWith("next:"));
  expect(lines[next]).toBe(
    "next:   finish the header row (note: half done) [recorded just now by s-1]",
  );
  expect(lines[next + 1]).toStartWith("gates:  workit ledger verdict verified --branch feature/x");
  expect(lines.filter((entry) => entry.startsWith("next:"))).toHaveLength(1);
});

test("G no recorded step, or a --record without --next, W handoff runs, T the computed command is the next: line", async () => {
  const root = repo();
  const computed = "next:   workit ledger verdict verified --branch feature/x";
  const before = await run(root, ["handoff"]);
  expect(line(before, "next:")).toStartWith(computed);
  expect(line(before, "gates:")).toBeUndefined();
  await record(root, "s-1", "--note", "half done");
  const after = await run(root, ["handoff"]);
  expect(line(after, "next:")).toStartWith(computed);
  expect(line(after, "last handoff")).toContain("half done");
});

test.each([{ type: "pr.merged" }, { type: "pr.status", state: "merged" }])(
  "G a PR of the branch landed after the step was recorded (%o), T the step is possibly outdated with the reason; one recorded after the merge is not",
  async (row) => {
    const root = repo();
    await record(root, "s-1", "--next", "finish the header row");
    merged(root, row);
    expect(line(await run(root, ["handoff"]), "next:")).toStartWith(
      "next:   possibly outdated (PR #7 of feature/x merged after it was recorded): finish the header row",
    );
    await record(root, "s-2", "--next", "start the footer");
    expect(line(await run(root, ["handoff"]), "next:")).toStartWith("next:   start the footer");
  },
);

test("G a PR that was only closed or is still open, T the recorded step is not outdated", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "finish the header row");
  merged(root, { type: "pr.status", state: "open" });
  merged(root, { type: "pr.status", state: "closed" });
  expect((await brief(root)).recordedNext?.outdated).toBeNull();
});

test("G the branch was merged into the base outside Workit, T its step is possibly outdated; a branch with no commits of its own is not", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "finish the header row");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "--no-edit", "feature/x");
  git(root, "branch", "feature/fresh", "main~1");
  git(root, "checkout", "-q", "feature/x");
  expect(line(await run(root, ["handoff"]), "next:")).toContain(
    "possibly outdated (every commit of feature/x is already in main)",
  );
  git(root, "checkout", "-q", "feature/fresh");
  await record(root, "s-1", "--next", "start");
  expect((await brief(root)).recordedNext).toMatchObject({ text: "start", outdated: null });
});

test("G the branch's upstream was deleted and pruned, T its step is possibly outdated", async () => {
  const root = repo();
  const remote = mkdtempSync(path.join(os.tmpdir(), "wk-handoff-remote-"));
  dirs.push(remote);
  git(remote, "init", "-q", "--bare");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "feature/x");
  await record(root, "s-1", "--next", "finish the header row");
  expect((await brief(root)).recordedNext?.outdated).toBeNull();
  git(remote, "update-ref", "-d", "refs/heads/feature/x");
  git(root, "fetch", "-q", "--prune");
  expect((await brief(root)).recordedNext?.outdated).toBe("feature/x was deleted on its remote");
});

test("G a step recorded on a branch that is gone, W handoff runs on another branch, T its ledger row says possibly outdated", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "finish the header row");
  git(root, "checkout", "-q", "main");
  expect(await run(root, ["handoff"])).not.toContain("possibly outdated");
  git(root, "branch", "-D", "feature/x");
  const stdout = await run(root, ["handoff"]);
  expect(stdout).toContain(
    "handoff [feature/x]  possibly outdated (feature/x no longer exists): next: finish the header row",
  );
  expect(line(stdout, "next:")).not.toContain("header row");
});

test("G steps recorded by six other sessions, T the newest is the headline and the rest are counted, four of them on one line each", async () => {
  const root = repo();
  await record(root, "s-0", "--next", "replaced by the same session");
  for (let index = 0; index < 7; index += 1)
    await record(root, `s-${index}`, "--next", `step ${index}\nsecond line`);
  const stdout = await run(root, ["handoff"]);
  expect(line(stdout, "next:")).toStartWith("next:   step 6");
  const lines = stdout.split("\n");
  const others = lines.findIndex((entry) => entry.startsWith("others:"));
  expect(lines[others]).toBe("others: 6 more recorded next steps on this branch");
  expect(lines.slice(others + 1, others + 6)).toEqual([
    ...[5, 4, 3, 2].map((n) => `  step ${n} second line [recorded just now by s-${n}]`),
    "  … and 2 more",
  ]);
});

test("G --json, T next, nextCommand and lastHandoff keep their meaning and the recorded steps are new fields", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "first");
  await record(root, "s-2", "--next", "second", "--note", "n");
  const data = await brief(root);
  expect(data.next).toBe(data.nextCommand);
  expect(data.nextCommand).toStartWith("workit ledger verdict verified");
  expect(data.lastHandoff).toEqual({ at: expect.any(String), note: "n", next: "second" });
  expect(data.recordedNext).toMatchObject({ text: "second", note: "n", session: "s-2" });
  expect(data.otherNexts).toMatchObject([{ text: "first", session: "s-1" }]);
  expect(data.otherNextCount).toBe(1);
});

test.each(["workit check test", "workit pr create", "workit pr status --pr 12"])(
  "G a recorded --next that reads like a computed command (%s), T it is the newest step",
  async (step) => {
    const root = repo();
    await record(root, "s-1", "--next", "Write the docs");
    await record(root, "s-1", "--next", step);
    const stdout = await run(root, ["handoff"]);
    expect(line(stdout, "next:")).toBe(`next:   ${step} [recorded just now by s-1]`);
    expect(line(stdout, "others:")).toBeUndefined();
  },
);

test("G a recorded step, W handoff --next names the current gate command, recorded or not, T the step given now is the headline", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "Write the docs");
  const { nextCommand } = await brief(root);
  const stdout = await run(root, ["handoff", "--next", nextCommand]);
  expect(line(stdout, "next:")).toBe(`next:   ${nextCommand}`);
  expect(stdout).toContain("\n  Write the docs [recorded just now by s-1]");
  await record(root, "s-2", "--next", nextCommand);
  expect((await brief(root)).recordedNext).toMatchObject({ text: nextCommand, session: "s-2" });
});

test("G a --record without --next after a recorded step, T the step stays the headline", async () => {
  const root = repo();
  await record(root, "s-1", "--next", "Write the docs");
  await record(root, "s-1", "--note", "half done");
  await record(root, "s-1", "--next", "  ");
  expect((await brief(root)).recordedNext?.text).toBe("Write the docs");
});

test("G rows written before the marker, T a computed command among them is no step", async () => {
  const root = repo();
  for (const next of ["Write the docs", "workit check test", "workit pr create"]) {
    const row = appendObserved(root, {
      type: "handoff",
      branch: "feature/x",
      head: null,
      actor: { host: "cli", session: "s-1", agentId: null },
      note: null,
      next,
    });
    expect(row.ok).toBe(true);
  }
  expect((await brief(root)).recordedNext?.text).toBe("Write the docs");
});

test("G this session recorded an earlier step, T others: lists only the other sessions' steps", async () => {
  const root = repo();
  await record(root, "s-2", "--next", "review the parser");
  await record(root, "s-1", "--next", "Write the docs");
  const others = (stdout: string) => {
    const lines = stdout.split("\n");
    const at = lines.findIndex((entry) => entry.startsWith("others:"));
    return at === -1 ? [] : lines.slice(at, at + 2);
  };
  const listed = [
    "others: 1 more recorded next step on this branch",
    "  review the parser [recorded just now by s-2]",
  ];
  expect(others(await record(root, "s-1", "--next", "publish the docs"))).toEqual(listed);
  await record(root, "s-3", "--next", "tag the release");
  expect(others(await run(root, ["handoff"], { WORKIT_SESSION_ID: "s-1" }))).toEqual(listed);
});

test("G huge recorded steps from many sessions, T the printed brief stays within 4 KB and keeps the headline's age", async () => {
  const root = repo();
  for (let index = 0; index < 6; index += 1)
    await record(root, `s-${index}`, "--next", "é".repeat(1500), "--note", "n".repeat(300));
  const stdout = await run(root, ["handoff"]);
  expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(4096);
  expect(stdout).not.toContain("\uFFFD");
  expect(line(stdout, "next:")).toEndWith("[recorded just now by s-5]");
  expect(line(stdout, "gates:")).toBeDefined();
});

test("G a session whose cwd has a recorded step, W continue-in builds its brief, T the step is the headline and the gates follow", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-handoff-continue-"));
  dirs.push(root);
  const work = path.join(root, "work");
  mkdirSync(work);
  init(work);
  const projects = path.join(root, "projects");
  cpSync(path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects"), projects, {
    recursive: true,
  });
  const id = "22222222-2222-4222-8222-222222222222";
  const transcript = path.join(projects, "-home-dev-proj", `${id}.jsonl`);
  writeFileSync(transcript, readFileSync(transcript, "utf8").replaceAll("/home/dev/proj", work));
  await record(work, "s-1", "--next", "finish the header row");
  const stdout = await run(
    root,
    ["sessions", "continue-in", id, "--host", "codex", "--print", "--json"],
    {
      WORKIT_STATE_DIR: path.join(root, "state"),
      WORKIT_CLAUDE_PROJECTS_DIR: projects,
      WORKIT_CODEX_DIR: path.join(root, "no-codex"),
      WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
    },
  );
  const text = JSON.parse(stdout).data.brief as string;
  expect(line(text, "next:")).toBe("next:   finish the header row [recorded just now by s-1]");
  expect(line(text, "gates:")).toBeDefined();
});

test("Given a step and a note with a token in them, When they are recorded, Then neither the ledger nor any brief has it, also not of an old row", async () => {
  const root = repo();
  const token = `ghp_${"Ab1".repeat(12)}`;
  await record(root, "s-one", "--next", `try ${token} on the lab`, "--note", `got ${token}`);
  const file = path.join(root, ".git/workit/ledger/ledger.jsonl");
  expect(readFileSync(file, "utf8")).toContain("try [REDACTED] on the lab");
  expect(readFileSync(file, "utf8")).not.toContain(token);
  merged(root, {
    type: "handoff",
    actor: { host: "cli", session: "s-old", agentId: null },
    branch: "feature/x",
    next: `old ${token}`,
    note: `old ${token}`,
    nextGiven: true,
  });
  // The branch it stands on, and a path that is not committed.
  git(root, "checkout", "-qb", `feature/${token}`);
  writeFileSync(path.join(root, `${token}.txt`), "x\n");
  await record(root, "s-two", "--next", `go on with ${token}`);
  for (const args of [
    ["handoff"],
    ["handoff", "--json"],
    ["catch-up", "--repo"],
    ["catch-up", "--repo", "--json"],
  ]) {
    const text = await run(root, args);
    expect(text, args.join(" ")).toContain("[REDACTED]");
    expect(text, args.join(" ")).not.toContain(token);
  }
});
