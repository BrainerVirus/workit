import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { changelogForms } from "@/test/shared/helpers/changelog-forms";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// `workit git rebase` over CHANGELOG.md (#791): fanout slices that each add an
// Unreleased entry rebase onto one another's merges without a manual step,
// with no merge driver installed; any other conflict still aborts.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-rebase-changelog-");
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const doc = (entries: string[], released = "- first\n") =>
  `# Changelog\n\n## [Unreleased]\n\n${entries.length ? `### Added\n\n${entries.map((e) => `- ${e}\n`).join("")}\n` : ""}## [1.0.0] - 2026-01-01\n\n### Added\n\n${released}`;

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

/** A repo whose main holds an empty-Unreleased CHANGELOG.md, with no merge driver. */
const setup = () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.write("CHANGELOG.md", doc([]));
  repo.git("add", "CHANGELOG.md");
  repo.git("commit", "-q", "-m", "docs: changelog");
  repo.git("push", "-q", "origin", "main");
  expect(existsSync(path.join(repo.cwd, ".gitattributes"))).toBe(false);
  return repo;
};

/** A slice branch cut from main that commits `files`, then main is checked out again. */
const slice = (repo: RemoteRepo, branch: string, files: Record<string, string>) => {
  repo.git("switch", "-q", "-c", branch, "main");
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", `feat: ${branch}`);
  repo.git("switch", "-q", "main");
};

/** Land `branch` on the remote main by a squash merge made in another clone. */
const land = (repo: RemoteRepo, branch: string) => {
  const other = path.join(repo.root, `land-${branch.replaceAll("/", "-")}`);
  git(repo.root, "clone", "-q", repo.bare, other);
  git(other, "config", "user.name", "t");
  git(other, "config", "user.email", "t@t");
  git(other, "config", "commit.gpgsign", "false");
  git(other, "fetch", "-q", repo.cwd, `${branch}:${branch}`);
  git(other, "merge", "-q", "--squash", branch);
  git(other, "commit", "-q", "-m", `feat: land ${branch}`);
  git(other, "push", "-q", "origin", "HEAD:refs/heads/main");
};

const changelog = (repo: RemoteRepo) => readFileSync(path.join(repo.cwd, "CHANGELOG.md"), "utf8");

test("Given 3 slices that each add an Unreleased entry, When slice 1 merges and slice 2 runs workit git rebase (then slice 2 merges and slice 3 rebases), Then each rebase succeeds keeping every entry, with no manual step", async () => {
  const repo = setup();
  slice(repo, "feature/one", { "one.txt": "1\n", "CHANGELOG.md": doc(["one"]) });
  slice(repo, "feature/two", { "two.txt": "2\n", "CHANGELOG.md": doc(["two"]) });
  slice(repo, "feature/three", { "three.txt": "3\n", "CHANGELOG.md": doc(["three"]) });

  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  const two = await run(["git", "rebase", "--json"], repo.cwd);
  expect(two.code, two.stdout + two.stderr).toBe(0);
  expect(two.json().data).toMatchObject({ rebased: true, changelogMerged: ["CHANGELOG.md"] });
  expect(changelog(repo)).toBe(doc(["one", "two"]));
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(repo.git("log", "-1", "--format=%s")).toBe("feat: feature/two");

  land(repo, "feature/two");
  repo.git("switch", "-q", "feature/three");
  const three = await run(["git", "rebase"], repo.cwd);
  expect(three.code, three.stdout + three.stderr).toBe(0);
  expect(three.stdout).toContain("changelog: kept both sides' Unreleased entries in CHANGELOG.md");
  expect(changelog(repo)).toBe(doc(["one", "two", "three"]));
  expect(existsSync(path.join(repo.cwd, "three.txt"))).toBe(true);
});

test("Given both sides change the same released line in CHANGELOG.md, When workit git rebase, Then it still aborts naming CHANGELOG.md and the branch is unchanged", async () => {
  const repo = setup();
  slice(repo, "feature/one", { "CHANGELOG.md": doc(["one"], "- first, theirs\n") });
  slice(repo, "feature/two", { "CHANGELOG.md": doc(["two"], "- first, mine\n") });
  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  const before = repo.git("rev-parse", "HEAD");

  const result = await run(["git", "rebase", "--json"], repo.cwd);
  expect(result.code).not.toBe(0);
  const envelope = result.json();
  expect(envelope.data).toMatchObject({ reason: "rebase_conflict", conflicts: ["CHANGELOG.md"] });
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("Given an append-only changelog conflict alongside a conflict in another file, When workit git rebase, Then it aborts naming the one that needs a person and the branch is unchanged", async () => {
  const repo = setup();
  slice(repo, "feature/one", { "base-0.txt": "theirs\n", "CHANGELOG.md": doc(["one"]) });
  slice(repo, "feature/two", { "base-0.txt": "mine\n", "CHANGELOG.md": doc(["two"]) });
  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  const before = repo.git("rev-parse", "HEAD");

  const result = await run(["git", "rebase", "--json"], repo.cwd);
  expect(result.code).not.toBe(0);
  expect(result.json().data.conflicts).toEqual(["base-0.txt"]);
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toBe("");
});

// #1398: git merges these two without a conflict, and wrong.
const race = (name: string) =>
  readFileSync(path.join(import.meta.dir, `../fixtures/changelog-roll-race/${name}.md`), "utf8");
const unreleased = (text: string) => text.split(/^(?=## \[)/mu)[1];

/** main holds a new entry, feature/roll the roll of 4.2.0 beside it. */
const rollRace = () => {
  const repo = setup();
  repo.write("CHANGELOG.md", race("base"));
  repo.git("commit", "-q", "-am", "docs: before the roll");
  repo.git("push", "-q", "origin", "main");
  slice(repo, "feature/entry", { "CHANGELOG.md": race("main") });
  slice(repo, "feature/roll", { "CHANGELOG.md": race("pr"), "roll.txt": "roll\n" });
  land(repo, "feature/entry");
  repo.git("switch", "-q", "feature/roll");
  return repo;
};

test.each([["rebase"], ["merge"]])(
  "Given a roll and a new entry on main that git merges without a conflict, When workit git %s runs with no driver installed, Then the new entry stays under Unreleased",
  async (verb) => {
    const repo = rollRace();
    const result = await run(["git", verb, "--json"], repo.cwd);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(unreleased(changelog(repo))).toBe(
      "## [Unreleased]\n\n### Fixed\n\n- `workit requests` reads a message also when the words it takes down ha\n\n",
    );
    expect(repo.git("status", "--porcelain")).toBe("");
  },
);

test("Given a merge where the changelog's released text and another file conflict, When workit git merge stops, Then both are named and the changelog holds markers", async () => {
  const repo = setup();
  slice(repo, "feature/one", { "x.txt": "1\n", "CHANGELOG.md": doc(["one"], "- first, theirs\n") });
  slice(repo, "feature/two", { "x.txt": "2\n", "CHANGELOG.md": doc(["two"], "- first, mine\n") });
  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  const result = await run(["git", "merge", "--json"], repo.cwd);
  expect(result.json().data.conflicts.toSorted()).toEqual(["CHANGELOG.md", "x.txt"]);
  expect(changelog(repo)).toContain("<<<<<<< ours\n- first, mine\n=======\n- first, theirs\n");
  expect(changelog(repo)).toContain("- two\n- one\n");
});

// The base rolled; the branch reworded an entry of that roll and added one. Git
// merges that without a conflict, the new entry under the release.
const open = (...entries: string[]) =>
  doc([]).replace(
    "## [1.0.0]",
    `### Fixed\n\n${entries.map((one) => `- ${one}\n`).join("")}\n## [1.0.0]`,
  );
const SHIPPED = ["alpha", "beta", "gamma", "delta"];
const unsureRace = () => {
  const repo = setup();
  repo.write("CHANGELOG.md", open(...SHIPPED));
  repo.git("commit", "-q", "-am", "docs: before the roll");
  repo.git("push", "-q", "origin", "main");
  slice(repo, "feature/roll", {
    "CHANGELOG.md": open(...SHIPPED).replace(
      "## [Unreleased]\n",
      "## [Unreleased]\n\n## [1.1.0] - 2026-02-01\n",
    ),
  });
  slice(repo, "feature/entry", {
    "CHANGELOG.md": open("alpha", "beta, better", "gamma", "delta", "brand new"),
  });
  land(repo, "feature/roll");
  repo.git("switch", "-q", "feature/entry");
  return repo;
};

/** The first command printed at a stop, or the next one after a success: what an agent that only follows does. */
const printed = (said: string): string | null =>
  /^\s*(?:unblock|next): (.+?)(?:\s+#.*)?$/mu.exec(said)?.[1] ?? null;

/** Follows what is printed until the push, with no editor and no terminal; every command it ran. */
const follow = async (cwd: string, first: string) => {
  const ran: string[] = [];
  let said = "";
  for (let next: string | null = first; next && !next.startsWith("workit git push");) {
    ran.push(next);
    if (ran.length > 8) break;
    const [program, ...args] = next.split(" ");
    if (program === "workit") {
      const result = await run(args, cwd);
      said = result.stdout + result.stderr;
    } else {
      const result = spawnSync(program ?? "", args, {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, PATH: process.env.PATH ?? "", EDITOR: "false", VISUAL: "false" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      said = result.stdout + result.stderr;
    }
    next = printed(said);
  }
  return { ran, said };
};

// 1.1.0 reads as it was shipped; what the branch wrote is under Unreleased.
const RIGHT = open("beta, better", "brand new").replace(
  "## [1.0.0]",
  `## [1.1.0] - 2026-02-01\n\n### Fixed\n\n${SHIPPED.map((one) => `- ${one}\n`).join("")}\n## [1.0.0]`,
);

test("Given a base that rolled and a branch that reworded an open entry and added one, When workit git rebase runs, Then it aborts with the branch unchanged, naming the line, the entry and one way on", async () => {
  const repo = unsureRace();
  const before = repo.git("rev-parse", "HEAD");
  const result = await run(["git", "rebase"], repo.cwd);
  const said = result.stdout + result.stderr;
  expect(result.code, said).not.toBe(0);
  expect(existsSync(path.join(repo.cwd, ".git", "rebase-merge"))).toBe(false);
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(said).toContain(
    "CHANGELOG.md: changelog conflict: Workit's merge would lose or repeat the line \"- ",
  );
  expect(said).toContain('"brand new" under a release that did not ship it');
  expect(printed(said)).toBe("workit git merge origin/main");
  expect(said).not.toContain("git rebase --continue");
});

test.each([["rebase"], ["merge"]])(
  "Given that race, When only what is printed is done from workit git %s on, without an editor or a terminal, Then the merge is committed with a right changelog",
  async (verb) => {
    const repo = unsureRace();
    const { ran, said } = await follow(repo.cwd, `workit git ${verb}`);
    expect(ran, said).toEqual([
      `workit git ${verb}`,
      ...(verb === "rebase" ? ["workit git merge origin/main"] : []),
      "workit changelog check --fix",
      "workit git merge --continue",
    ]);
    expect(changelog(repo)).toBe(RIGHT);
    expect(repo.git("show", "HEAD:CHANGELOG.md")).toBe(RIGHT.trim());
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(repo.git("rev-list", "--count", "--merges", "HEAD")).toBe("1");
  },
);

test("Given that race in a plain git rebase, When only what is printed is done, Then the rebase ends with a right changelog", async () => {
  const repo = unsureRace();
  repo.git("fetch", "-q", "origin");
  // A driver that fails, as an installed one that is not sure: git stops.
  writeFileSync(path.join(repo.cwd, ".git", "info", "attributes"), "CHANGELOG.md merge=stop\n");
  spawnSync("git", ["-c", "merge.stop.driver=exit 1", "rebase", "origin/main"], {
    cwd: repo.cwd,
    timeout: 30_000,
  });
  expect(existsSync(path.join(repo.cwd, ".git", "rebase-merge"))).toBe(true);
  const { said } = await follow(repo.cwd, "workit changelog check --fix");
  expect(changelog(repo), said).toBe(RIGHT);
});

test.each([
  ["as git left it", (text: string) => text, '"brand new" is under [1.1.0], Fixed'],
  [
    "with the new entry deleted",
    (text: string) => text.replace("- brand new\n", ""),
    'lost "brand new"',
  ],
  [
    "with only the new entry moved",
    (text: string) =>
      text
        .replace("- brand new\n", "")
        .replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n\n- brand new\n"),
    'lost "beta", which a side of the merge has under [1.1.0], Fixed',
  ],
])(
  "Given a merge stopped on that race and the file %s, When it is added and continued, Then it is refused naming the entry and the command, and following that mends it",
  async (_name, change, named) => {
    const repo = unsureRace();
    await run(["git", "merge"], repo.cwd);
    repo.write("CHANGELOG.md", change(changelog(repo)));
    repo.git("add", "CHANGELOG.md");
    const refused = await run(["git", "merge", "--continue"], repo.cwd);
    const said = refused.stdout + refused.stderr;
    expect(refused.code, said).not.toBe(0);
    expect(said).toContain(named);
    expect(printed(said)).toBe("workit changelog check --fix");
    expect(existsSync(path.join(repo.cwd, ".git", "MERGE_HEAD"))).toBe(true);
    await follow(repo.cwd, "workit changelog check --fix");
    const text = changelog(repo);
    const [, now, released] = text.split(/^(?=## \[)/mu);
    expect(now).toContain("- brand new\n");
    expect(now).toContain("- beta, better\n");
    expect(released?.match(/^- .*$/gmu)?.toSorted()).toEqual([
      "- alpha",
      "- beta",
      "- delta",
      "- gamma",
    ]);
    expect(repo.git("status", "--porcelain")).toBe("");
  },
);

test("Given a merge stopped on that race, When a person writes a right changelog in their own order, Then --continue takes it", async () => {
  const repo = unsureRace();
  await run(["git", "merge"], repo.cwd);
  const mine = RIGHT.replace("- beta, better\n- brand new\n", "- brand new\n- beta, better\n");
  repo.write("CHANGELOG.md", mine);
  const result = await run(["git", "merge", "--continue"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(repo.git("show", "HEAD:CHANGELOG.md")).toBe(mine.trim());
});

test.each([
  ["one side's words", "- first, mine\n", 0],
  ["new words for both", "- first, ours and theirs\n", 0],
  ["neither", "", 1],
])(
  "Given both sides reworded a released entry, When a person writes %s between the markers, Then --continue takes it unless both were dropped",
  async (_name, choice, code) => {
    const repo = setup();
    slice(repo, "feature/one", { "CHANGELOG.md": doc(["one"], "- first, theirs\n") });
    slice(repo, "feature/two", { "CHANGELOG.md": doc(["two"], "- first, mine\n") });
    land(repo, "feature/one");
    repo.git("switch", "-q", "feature/two");
    await run(["git", "merge"], repo.cwd);
    expect((await run(["git", "merge", "--continue"], repo.cwd)).stderr).toContain("markers");
    repo.write("CHANGELOG.md", changelog(repo).replace(/<{7}[\s\S]*>{7} theirs\n/u, choice));
    const result = await run(["git", "merge", "--continue"], repo.cwd);
    expect(result.code, result.stdout + result.stderr).toBe(code);
  },
);

/** One verb on a branch beside main; and what git alone, without Workit, makes of the same two. */
const beside = async (verb: "rebase" | "merge", base: string, trunk: string, branch: string) => {
  const repo = setup();
  repo.write("CHANGELOG.md", base);
  repo.git("commit", "-q", "-am", "docs: base");
  repo.git("push", "-q", "origin", "main");
  slice(repo, "feature/one", { "CHANGELOG.md": trunk });
  slice(repo, "feature/two", { "CHANGELOG.md": branch });
  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  repo.git("fetch", "-q", "origin");
  const twin = path.join(repo.root, "twin");
  cpSync(repo.cwd, twin, { recursive: true });
  const alone = spawnSync("git", ["-c", "core.editor=true", verb, "origin/main"], {
    cwd: twin,
    encoding: "utf8",
    timeout: 30_000,
  });
  const plain = alone.status === 0 ? readFileSync(path.join(twin, "CHANGELOG.md"), "utf8") : null;
  const result = await run(["git", verb], repo.cwd);
  return { code: result.code, said: result.stdout + result.stderr, text: changelog(repo), plain };
};

const VERBS = ["rebase", "merge"] as const;
test.each(changelogForms)(
  "Given a changelog headed as $name, When workit git rebase and merge run beside another entry and beside a roll, Then released history keeps its bytes, and a form Workit does not read is as git alone leaves it",
  async ({ read, history, base, apart, together, rolled, entry }) => {
    for (const verb of VERBS) {
      const easy = await beside(verb, base, apart[0], apart[1]);
      expect(easy.code, easy.said).toBe(0);
      expect(easy.text).toBe(easy.plain ?? "git alone stopped");
      expect(easy.text).toEndWith(history);

      const same = await beside(verb, base, together[0], together[1]);
      expect(same.plain).toBeNull();
      expect(same.code === 0, same.said).toBe(read);
      expect(same.said).not.toContain("changelog check --fix");
      if (read) {
        expect(same.text).toEndWith(history);
        expect(same.text).toMatch(/- new (?:one|two)\n- new (?:one|two)\n/u);
      }

      const roll = await beside(verb, base, rolled, entry);
      expect(roll.code, roll.said).toBe(0);
      if (read) {
        // Unreleased has the new entry alone; the release is as it was rolled.
        expect(roll.text).toEndWith(rolled.slice(rolled.indexOf("- open c")));
        expect(roll.text.indexOf("- new two\n")).toBeGreaterThan(0);
        expect(roll.text.indexOf("- new two\n")).toBeLessThan(roll.text.indexOf("- open a\n"));
      } else expect(roll.text).toBe(roll.plain ?? "git alone stopped");
      expect(roll.text).toEndWith(history);
    }
  },
);

test("Given a changelog that is not UTF-8, When workit git rebase runs beside another entry, Then every byte is as git keeps it", async () => {
  const repo = setup();
  const file = path.join(repo.cwd, "CHANGELOG.md");
  const text = (a: string, z: string) =>
    Buffer.from(doc(["caf\u00e9", `b${a}`, "c", "d", "e", `f${z}`]), "latin1");
  const commit = (branch: string, bytes: Buffer) => {
    repo.git("switch", "-q", "-c", branch, "main");
    writeFileSync(file, bytes);
    repo.git("commit", "-q", "-am", `docs: ${branch}`);
    repo.git("switch", "-q", "main");
  };
  writeFileSync(file, text("", ""));
  repo.git("commit", "-q", "-am", "docs: latin");
  repo.git("push", "-q", "origin", "main");
  commit("feature/one", text("1", ""));
  commit("feature/two", text("", "2"));
  land(repo, "feature/one");
  repo.git("switch", "-q", "feature/two");
  const result = await run(["git", "rebase"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(readFileSync(file)).toEqual(text("1", "2"));
  expect(repo.git("status", "--porcelain")).toBe("");
});
