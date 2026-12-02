// #1017: a repo rename or move needs one user command, `workit workspace set
// <ws> glob=<new>`, which keeps the entry's grants. Where an entry's grants
// apply is the user's, like remotes: refused in an agent shell or headless.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAutonomy } from "@/packages/workit-core/src/autonomy";
import type { Io } from "@/packages/workit-cli/src/output";
import type { GrantDeps } from "@/packages/workit-cli/src/verbs/grant";
import { runWorkspace } from "@/packages/workit-cli/src/verbs/workspace";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root = "";
beforeAll(() => {
  configHome = useConfigHome("wk-workspace-glob-");
});
afterAll(() => configHome.restore());

const file = () => path.join(configHome.configDir, "workspaces.json");
const work = () =>
  JSON.parse(readFileSync(file(), "utf8")).workspaces.find(
    (entry: { name: string }) => entry.name === "work",
  );

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-workspace-glob-root-"))).replaceAll(
    "\\",
    "/",
  );
  for (const dir of ["old/repo", "code/new/repo"])
    mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(
    file(),
    `${JSON.stringify(
      {
        workspaces: [
          {
            name: "work",
            glob: `${root}/old/*`,
            vcs: { provider: "github", account: "me" },
            autonomy: { merge: "verified" },
            defaultEndpoint: "merged",
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
});
afterEach(() => {
  for (const name of [file(), `${file()}.bak`]) rmSync(name, { force: true });
  rmSync(root, { recursive: true, force: true });
});

const AGENT_ENV = { CLAUDECODE: "1" };
const headless: GrantDeps = { interactive: () => false, ask: async () => "" };
const terminal = (answer: string, asked: string[] = []): GrantDeps => ({
  interactive: () => true,
  ask: async (question) => {
    asked.push(question);
    return answer;
  },
  confirm: async (question) => {
    asked.push(question);
    return answer === "y";
  },
});

const run = async (argv: string[], env: NodeJS.ProcessEnv, deps: GrantDeps) => {
  let stdout = "";
  const io: Io = {
    json: true,
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await runWorkspace(argv, io, deps);
  return { code, json: () => JSON.parse(stdout) };
};

test("Given set work glob=~/code/new/* at the user's terminal, When confirmed, Then the glob moves, ~ is the home, and the grants are kept", async () => {
  const asked: string[] = [];
  const done = await run(
    ["set", "work", "glob=~/code/new/*"],
    { HOME: root },
    terminal("y", asked),
  );
  expect(done.code).toBe(0);
  expect(work().glob).toBe(`${root}/code/new/*`);
  expect(work().autonomy).toEqual({ merge: "verified" });
  expect(work().defaultEndpoint).toBe("merged");
  expect(asked.join("\n")).toContain(`Folders matching ${root}/code/new/* get "work"'s grants`);
  const moved = resolveAutonomy(path.join(root, "code", "new", "repo"));
  expect(moved.workspace).toBe("work");
  expect(moved.grants.merge).toBe("verified");
  expect(resolveAutonomy(path.join(root, "old", "repo")).workspace).toBeNull();
});

test("Given set glob from an agent shell or headless, When run, Then it is refused, names the user's command, and changes nothing", async () => {
  const before = readFileSync(file(), "utf8");
  const asked: string[] = [];
  const spec = `glob=${root}/code/*`;
  const agent = await run(["set", "work", spec], AGENT_ENV, terminal("y", asked));
  expect(agent.code).toBe(3);
  expect(agent.json().error).toContain("grant_raise_refused");
  expect(agent.json().unblock).toContain(`workit workspace set work '${spec}'`);
  expect(asked).toEqual([]);
  const quiet = await run(["set", "work", spec], {}, headless);
  expect(quiet.json().error).toContain("grant_raise_refused");
  expect(readFileSync(file(), "utf8")).toBe(before);
});

test("Given a declined or unsupported glob, When set runs at the terminal, Then nothing is written", async () => {
  const before = readFileSync(file(), "utf8");
  const declined = await run(["set", "work", `glob=${root}/code/*`], {}, terminal("n"));
  expect(declined.json().code).toBe("blocked");
  const bad = await run(["set", "work", `glob=${root}/[ab]/*`], {}, terminal("y"));
  expect(bad.json().code).toBe("invalid_input");
  expect((await run(["set", "work", "glob.x=1"], {}, terminal("y"))).json().code).toBe(
    "invalid_input",
  );
  // The name still never changes through set.
  expect((await run(["set", "work", "name=other"], {}, terminal("y"))).code).toBe(3);
  expect(readFileSync(file(), "utf8")).toBe(before);
});

test("Given a glob that reaches every checkout, a relative one or a .. segment, When set runs at the user's terminal, Then it is refused before any question and nothing is written", async () => {
  const before = readFileSync(file(), "utf8");
  for (const glob of [
    "/",
    "/**",
    "/*",
    "**",
    "*",
    "~",
    "~/*",
    "~/**",
    "relative/**",
    "null",
    "~user/x",
    `${root}/a/../**`,
  ]) {
    const asked: string[] = [];
    const refused = await run(
      ["set", "work", `glob=${glob}`],
      { HOME: root },
      terminal("y", asked),
    );
    expect(refused.json().code, glob).toBe("invalid_input");
    expect(asked, glob).toEqual([]);
  }
  expect(readFileSync(file(), "utf8")).toBe(before);
  // A folder under the home is fine.
  expect((await run(["set", "work", "glob=~/code/*"], { HOME: root }, terminal("y"))).code).toBe(0);
});
