// #1516: a removed name answers with one line, an old setting never fails, and
// the commit lint names the rule for a major version.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { main } from "@/packages/workit-cli/src/main";
import { REMOVED_NAMES } from "@/packages/workit-cli/src/removed-names";
import { findVerb } from "@/packages/workit-cli/src/verbs/registry";
import { readConfigFromDir } from "@/packages/workit-core/src/core/config";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const scratch = mkdtempSync(path.join(os.tmpdir(), "wk-removed-names-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const run = async (...argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: scratch,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

test.each([
  [["machine", "scan"]],
  [["machine", "check", "--changed"]],
  [["machine", "--help"]],
  [["help", "machine"]],
])(
  "Given the removed `workit machine`, When %p runs, Then one line says so and it exits 2",
  async (argv) => {
    const { code, stdout, stderr } = await run(...argv);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr.trim().split("\n")).toHaveLength(1);
    expect(stderr).toContain("workit machine is gone since 5.1: nothing replaces it");
  },
);

test("Given each row of the table, When its name runs, Then one line names the version and what to use", async () => {
  expect(Object.keys(REMOVED_NAMES)).toEqual([
    "machine",
    "requests",
    "launch",
    "breaks",
    "sessions ask",
    "sessions loop",
    "sessions resume",
    "evidence",
    "policy",
    "state",
  ]);
  for (const [name, { since, instead }] of Object.entries(REMOVED_NAMES)) {
    const [verb, sub] = name.split(" ");
    const subs = findVerb(verb)?.subcommands?.map((each) => each.name);
    expect(sub === undefined ? subs : subs?.includes(sub), name).toBe(
      sub === undefined ? undefined : false,
    );
    // With what 5.0.1 took behind it, asked for help, and without anything.
    for (const argv of [
      [verb, sub],
      [verb, sub, "x", "--check", "test"],
      [verb, sub, "codex", "--auto-upgrade", "--", "--version"],
      [verb, sub, "--set", "off", "--workspace"],
      [verb, sub, "--help"],
      ["help", verb, sub],
    ]) {
      const { code, stdout, stderr } = await run(...argv.filter((word) => word !== undefined));
      expect(code, argv.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr.trim().split("\n"), argv.join(" ")).toHaveLength(1);
      expect(stderr).toContain(`workit ${name} is gone since ${since}: ${instead}`);
    }
  }
});

test("Given a repo with an old .workit/machines.json, When doctor runs in a folder of it, Then one info row says it is ignored; without the file there is no row", () => {
  const repo = path.join(scratch, "repo");
  const inner = path.join(repo, "src");
  mkdirSync(inner, { recursive: true });
  const git = spawnSync("git", ["init", "-q", repo], { encoding: "utf8", timeout: 30_000 });
  expect(git.status).toBe(0);
  const row = () =>
    runDoctor({
      host: "cli",
      cwd: inner,
      home: scratch,
      configDir: path.join(scratch, "config"),
      stateDir: path.join(scratch, "state"),
      env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: path.join(scratch, "config") },
    }).checks.find((check) => check.id === "removed_settings");
  expect(row()).toBeUndefined();
  mkdirSync(path.join(repo, ".workit"));
  // Not even valid JSON: nothing reads it any more.
  writeFileSync(path.join(repo, ".workit", "machines.json"), "{ broken");
  expect(row()).toEqual({
    id: "removed_settings",
    status: "info",
    detail:
      ".workit/machines.json is ignored since 5.1 (workit machine is gone); you can delete it",
  });
});

test("Given a config.json with settings of a removed part, When doctor runs outside a repo, Then one info row names them, no row calls them wrong, and the other settings still count", () => {
  const configDir = path.join(scratch, "old-config");
  mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, "config.json");
  const old = {
    locale: "es",
    catchUp: "off",
    requests: "silent",
    requestsModels: { openai: "small" },
    breaks: { default: "ask", workspaces: { shop: "off" } },
    breaksSetAt: "2026-12-01T00:00:00.000Z",
  };
  writeFileSync(file, JSON.stringify(old));
  const { checks } = runDoctor({
    host: "cli",
    cwd: scratch,
    home: scratch,
    configDir,
    stateDir: path.join(scratch, "state"),
    env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: configDir },
  });
  expect(checks.find(({ id }) => id === "removed_settings")).toEqual({
    id: "removed_settings",
    status: "info",
    detail: [
      `requests, requestsModels in ${file}: No longer read, ignored: the verb \`requests\` is gone since 5.1; you can delete it`,
      `breaks, breaksSetAt in ${file}: No longer read, ignored: the verb \`breaks\` is gone since 5.1, and the host's own setting says when it compacts; you can delete it`,
    ].join("; "),
  });
  expect(checks.find(({ id }) => id === "config_schema")?.status).toBe("pass");
  expect(readConfigFromDir(configDir)).toMatchObject({ locale: "es", catchUp: "off" });
});

test("Given `requests` in workspaces.json, at its top or in a workspace, When doctor runs, Then the info row names each place, and an unknown key beside it still warns", () => {
  const configDir = path.join(scratch, "old-workspaces");
  mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, "workspaces.json");
  const rows = (extra: Record<string, unknown>) => {
    const workspaces = [{ name: "a", glob: "/nowhere/**", requests: "silent", ...extra }];
    writeFileSync(file, JSON.stringify({ requests: "silent", workspaces }));
    const { checks } = runDoctor({
      host: "cli",
      cwd: scratch,
      home: scratch,
      configDir,
      stateDir: path.join(scratch, "state"),
      env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: configDir },
    });
    const row = (id: string) => checks.find((check) => check.id === id);
    return { removed: row("removed_settings"), schema: row("config_schema") };
  };
  const { removed, schema } = rows({});
  expect(removed).toEqual({
    id: "removed_settings",
    status: "info",
    detail: `requests, workspaces[0].requests in ${file}: No longer read, ignored: the verb \`requests\` is gone since 5.1; you can delete it`,
  });
  expect(schema?.status).toBe("pass");
  const typo = rows({ reqests: "silent" }).schema;
  expect(typo?.status).toBe("warn");
  expect(typo?.detail).toContain("reqests");
  expect(typo?.detail).not.toContain('"requests"');
});

test("Given open requests that 5.0 kept, When doctor runs, Then one info row says how many, where and how to read them; it goes with the folder, and closed ones alone have none", () => {
  const stateDir = path.join(scratch, "words-state");
  const root = path.join(stateDir, "requests");
  const row = () =>
    runDoctor({
      host: "cli",
      cwd: scratch,
      home: scratch,
      configDir: path.join(scratch, "config"),
      stateDir,
      env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: path.join(scratch, "config") },
    }).checks.filter(({ id }) => id === "removed_requests");
  const keep = (folder: string, file: string) => {
    mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, folder, file), "[]");
  };
  keep("app-0123456789ab", "c03e58a1f6d2.closed");
  expect(row()).toEqual([]);
  keep("app-0123456789ab", "4b1f0c9d27ae.open");
  keep("web-ba9876543210", "a90c11d2e7b4.open");
  const [found, ...more] = row();
  expect(more).toEqual([]);
  expect(found.status).toBe("info");
  expect(found.detail).toStartWith("2 open requests of yours");
  expect(found.detail).toContain(`are in ${root}: open the files that end in .open`);
  expect(found.detail).toContain("delete the folder when you no longer need it");
  rmSync(root, { recursive: true });
  expect(row()).toEqual([]);
});

test("Given a title with `!`, When this repo's commit lint reads it, Then it fails and links the rule; the same title without it passes", () => {
  const lint = (title: string) =>
    spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "@commitlint", "cli", "cli.js"), "--verbose"],
      { cwd: REPO_ROOT, input: `${title}\n`, encoding: "utf8", timeout: 60_000 },
    );
  for (const title of ["feat!: drop a part", "fix(cli)!: drop a part"]) {
    const refused = lint(title);
    expect(refused.status, title).toBe(1);
    expect(refused.stdout).toContain("[subject-exclamation-mark]");
    expect(refused.stdout).toContain("docs/agents/release.md#when-a-version-is-major");
  }
  expect(lint("feat: drop a part").status).toBe(0);
});
