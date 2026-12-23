// #1308: the limit on the config backups of `workit upgrade` and `workit
// uninstall`. A file's change time cannot be set back, so an old copy is one
// made now and seen from a later clock.
import { afterEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as guarded from "@/packages/workit-cli/src/admin/guarded-fs";
import { applyUninstall, planUninstall } from "@/packages/workit-cli/src/admin/uninstall";
import { main } from "@/packages/workit-cli/src/main";
import { applyUpgrade, previewUpgrade } from "@/packages/workit-cli/src/upgrade";
import { sweepConfigBackups } from "@/packages/workit-cli/src/upgrade/backups";

setDefaultTimeout(30_000);

const DAY = 86_400_000;
const roots: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const COPY = "0123456789ab-config.json";
const start = Date.now();

const world = () => {
  const home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gc-backups-")));
  roots.push(home);
  const state = path.join(home, "state");
  const upgrades = path.join(state, "upgrades");
  mkdirSync(upgrades, { recursive: true });
  /** A backup folder made `day` days from now; its name says `named` days from now. */
  const backup = (
    day: number,
    options: { files?: string[]; named?: number; suffix?: string } = {},
  ) => {
    const stamp = new Date(start + (options.named ?? day) * DAY).toISOString().replaceAll(":", "-");
    const dir = path.join(upgrades, `${stamp}${options.suffix ?? ""}`);
    mkdirSync(dir);
    const at = new Date(start + day * DAY);
    for (const name of options.files ?? [COPY]) {
      writeFileSync(path.join(dir, name), "secret\n");
      if (day > 0) utimesSync(path.join(dir, name), at, at);
    }
    return dir;
  };
  const sweep = (day: number, dryRun = false) =>
    sweepConfigBackups(state, { dryRun, now: start + day * DAY });
  return { home, state, upgrades, backup, sweep };
};

const names = (entries: { path: string }[]) => entries.map((entry) => entry.path);

test("Given a backup with three newer ones made 90 days later, When gc sweeps, Then only it goes", () => {
  const w = world();
  const old = w.backup(0);
  const newer = [w.backup(95), w.backup(96), w.backup(97)];
  expect(names(w.sweep(100).removed)).toEqual([old]);
  expect(existsSync(old)).toBe(false);
  expect(newer.every((dir) => existsSync(dir))).toBe(true);
});

test("Given a third newer copy made only 80 days later, or only two newer copies, Then the old backup stays", () => {
  const near = world();
  near.backup(0);
  for (const day of [80, 96, 97]) near.backup(day);
  expect(near.sweep(400)).toMatchObject({ removed: [], kept: 4 });
  const few = world();
  few.backup(0);
  for (const day of [96, 97]) few.backup(day);
  expect(few.sweep(400)).toMatchObject({ removed: [], kept: 3 });
});

test("Given newer backups of another file or by the other command, Then they do not push out the only copies", () => {
  const w = world();
  w.backup(0, { files: [COPY, "ba9876543210-mcp.json"] });
  w.backup(0.001, { suffix: "-uninstall" });
  for (const day of [95, 96, 97]) w.backup(day);
  expect(w.sweep(400)).toMatchObject({ removed: [], kept: 5 });
});

test("Given newer folders that hold no file, Then they do not count as backups", () => {
  const w = world();
  const old = w.backup(0);
  const kept = [w.backup(95), w.backup(96)];
  for (const day of [97, 98, 99]) w.backup(day, { files: [] });
  expect(w.sweep(400)).toMatchObject({ removed: [], kept: 3 });
  expect([old, ...kept].every((dir) => existsSync(dir))).toBe(true);
});

test("Given older folders restored later with new file times, When gc runs the day after, Then the newest run's copy and the restored ones stay", () => {
  const w = world();
  const newest = w.backup(0);
  const restored = [-3, -2, -1].map((named) => w.backup(100, { named }));
  expect(w.sweep(101)).toMatchObject({ removed: [], kept: 4 });
  expect([newest, ...restored].every((dir) => existsSync(dir))).toBe(true);
});

test("Given a folder whose name says it is the newest, or newer ones whose names say they are older, Then nothing goes", () => {
  const w = world();
  w.backup(0, { named: 300 });
  for (const day of [95, 96, 97]) w.backup(day);
  expect(w.sweep(400)).toMatchObject({ removed: [], kept: 4 });
  const other = world();
  other.backup(0);
  other.backup(95, { named: -300 });
  for (const day of [96, 97]) other.backup(day);
  expect(other.sweep(400)).toMatchObject({ removed: [], kept: 4 });
});

test("Given a gc whose clock is years ahead or behind, Then backups made close together all stay", () => {
  for (const clock of [5000, -5000]) {
    const w = world();
    for (const day of [0, 1, 2, 3, 4]) w.backup(day);
    expect(w.sweep(clock)).toMatchObject({ removed: [], kept: 5 });
  }
});

test("Given newer backups dated by a clock that was ahead, When the clock is right again, Then the old one stays", () => {
  const w = world();
  w.backup(0);
  for (const day of [900, 901, 902]) w.backup(day);
  expect(w.sweep(1)).toMatchObject({ removed: [], kept: 4 });
});

test("Given an old CLI, a file Workit did not write, `manual` or a foreign folder, Then each stays and is named with its reason", () => {
  const w = world();
  const cli = w.backup(0);
  mkdirSync(path.join(cli, "cli-copies"));
  const mixed = w.backup(0.001, { files: [COPY, "notes.txt"] });
  const manual = path.join(w.upgrades, "manual");
  const foreign = path.join(w.upgrades, "my-own");
  for (const dir of [manual, foreign]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, COPY), "mine\n");
  }
  for (const day of [95, 96, 97]) w.backup(day);
  const out = w.sweep(400);
  expect(out.removed).toEqual([]);
  expect(Object.fromEntries(out.left.map((entry) => [entry.path, entry.reason]))).toEqual({
    [cli]: "it holds an old CLI or a wrapper of yours, which may be the only copy",
    [mixed]: "it holds more than config copies (notes.txt)",
    [manual]: "Workit did not make it",
    [foreign]: "Workit did not make it",
  });
  for (const dir of [cli, mixed, manual, foreign]) expect(existsSync(dir)).toBe(true);
});

test.skipIf(process.platform === "win32")(
  "Given a link with a backup's name, Then what it points at stays",
  () => {
    const w = world();
    const target = path.join(w.home, "elsewhere");
    mkdirSync(target);
    writeFileSync(path.join(target, COPY), "mine\n");
    symlinkSync(target, path.join(w.upgrades, "2020-01-01T00-00-00.000Z"));
    for (const day of [95, 96, 97]) w.backup(day);
    expect(w.sweep(400).removed).toEqual([]);
    expect(readFileSync(path.join(target, COPY), "utf8")).toBe("mine\n");
  },
);

test("Given a backup over the limit, When workit gc runs dry and then for real, Then it names the folder and why, and removes it only the second time", async () => {
  const w = world();
  const old = w.backup(0);
  for (const day of [95.5, 96, 97]) w.backup(day);
  const repo = path.join(w.home, "repo");
  spawnSync("git", ["init", "-q", "-b", "main", repo], { timeout: 20_000 });
  setSystemTime(new Date(start + 100 * DAY));
  const gc = async (...flags: string[]) => {
    let out = "";
    const write = (chunk: string) => void (out += chunk);
    const env = { ...process.env, WORKIT_STATE_DIR: w.state, WORKIT_SESSION_ID: "gc-backups" };
    expect(await main(["gc", ...flags], { cwd: repo, env, stdout: write, stderr: write })).toBe(0);
    return out;
  };
  const why = "each file in it has 3 newer upgrade copies, all made 95 or more days later";
  expect(await gc("--dry-run")).toContain(`would remove ${old}: ${why}`);
  expect(existsSync(old)).toBe(true);
  expect(await gc()).toContain(`removed ${old}: ${why}`);
  expect(existsSync(old)).toBe(false);
});

const uninstallHome = (home: string) => {
  const file = path.join(home, ".config/opencode/opencode.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ plugins: ["@workit-dev/opencode", "mine"] }, null, 2)}\n`,
  );
  return { home, env: { HOME: home, USERPROFILE: home }, stateDir: path.join(home, "state") };
};

test("Given an uninstall whose clock is behind every earlier backup, Then its own copy counts as the newest and stays, whatever the next gc's clock says", () => {
  for (const clock of [5000, -5000]) {
    const w = world();
    const paths = uninstallHome(w.home);
    for (const day of [200, 300, 400, 500]) w.backup(day, { suffix: "-uninstall" });
    const before = new Set(readdirSync(w.upgrades));
    expect(applyUninstall(planUninstall(paths), paths).ok).toBe(true);
    const own = readdirSync(w.upgrades).filter((name) => !before.has(name));
    expect(own).toHaveLength(1);
    // Three later backups of the same file, made right after it: it was the newest, so they are close.
    const [copy] = readdirSync(path.join(w.upgrades, own[0]));
    for (const day of [500.1, 500.2, 500.3]) w.backup(day, { files: [copy], suffix: "-uninstall" });
    w.sweep(clock);
    expect(existsSync(path.join(w.upgrades, own[0]))).toBe(true);
  }
});

test("Given a gc that runs between an uninstall's copy and its stamp, with the clock behind, Then the copy stays, also when the run was killed there", () => {
  const w = world();
  const paths = uninstallHome(w.home);
  const file = path.join(w.home, ".config/opencode/opencode.json");
  const name = `${createHash("sha256").update(file).digest("hex").slice(0, 12)}-opencode.json`;
  for (const day of [200, 300, 400]) w.backup(day, { files: [name], suffix: "-uninstall" });
  const before = new Set(readdirSync(w.upgrades));
  let swept: ReturnType<typeof w.sweep> | undefined;
  const stamp = spyOn(guarded, "utimesSync").mockImplementation(() => {
    swept ??= w.sweep(5000);
    throw new Error("killed");
  });
  try {
    applyUninstall(planUninstall(paths), paths);
  } finally {
    stamp.mockRestore();
  }
  const own = readdirSync(w.upgrades).filter((dir) => !before.has(dir));
  expect(own).toHaveLength(1);
  expect(swept?.removed).toEqual([]);
  // The stamp never came: every later gc leaves the folder and says why.
  const later = w.sweep(5000);
  expect(existsSync(path.join(w.upgrades, own[0], name))).toBe(true);
  expect(later.left).toEqual([
    {
      path: path.join(w.upgrades, own[0]),
      reason: "the run that made it did not finish its copies",
    },
  ]);
});

const upgradeDeps = (home: string) => ({
  home,
  run: () => ({ status: 0, stdout: "" }),
  processes: () => [],
  env: {
    PATH: path.join(home, "bin"),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    WORKIT_STATE_DIR: path.join(home, "state"),
  },
});

test("Given an upgrade that changes one of two config files, Then only that one has a backup", async () => {
  const w = world();
  const config = path.join(w.home, ".config/workit");
  mkdirSync(config, { recursive: true });
  const before = `${JSON.stringify({ locale: "en", trustedPaths: ["/x"] })}\n`;
  writeFileSync(path.join(config, "config.json"), before);
  writeFileSync(path.join(config, "workspaces.json"), '{"version":1,"workspaces":[]}\n');
  const deps = upgradeDeps(w.home);
  const result = await applyUpgrade(previewUpgrade([], deps), deps);
  expect(result.ok, result.error).toBe(true);
  expect(readFileSync(path.join(config, "config.json"), "utf8")).not.toContain("trustedPaths");
  const saved = readdirSync(result.backup!);
  expect(saved.map((name) => name.slice(13))).toEqual(["config.json"]);
  expect(readFileSync(path.join(result.backup!, saved[0]), "utf8")).toBe(before);
});
