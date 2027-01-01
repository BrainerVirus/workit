// What is true only with the compiled program on (docs/agents/compiled.md). The rest of it, with
// real installs: scripts/prove-program-failures.ts.
import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installOwned, nameProgram, writeLaunchers } from "@/packages/workit-cli/src/install/owned";
import { runUpgradeCommand } from "@/packages/workit-cli/src/upgrade";
import { npmName, RELEASE_PACKAGES } from "@/packages/workit-core/scripts/analyze-release-scope";
import { publishChanged } from "@/packages/workit-core/scripts/publish-changed-packages";
import {
  programFile,
  programPackage,
  programTarget,
} from "@/packages/workit-core/src/core/program-bin.mjs";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

const scratch = mkdtempSync(path.join(tmpdir(), "wk-program-on-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const put = (file: string, text: string, mode?: number): string => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, mode ? { mode } : {});
  return file;
};

/** A repository released as 1.0.0 in which only `changed` moved since. */
const released = (changed: string): string => {
  const root = mkdtempSync(path.join(scratch, "release-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { timeout: 30_000 });
  git("init", "-q", "-b", "main");
  for (const pkg of RELEASE_PACKAGES)
    put(
      path.join(root, "packages", pkg, "package.json"),
      JSON.stringify({ name: npmName(pkg), version: "1.0.1" }),
    );
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "chore: x");
  };
  commit();
  git("tag", "workit-dev-v1.0.0");
  put(path.join(root, "packages", changed, "more.ts"), "");
  commit();
  return root;
};

test("Given one part of the program changed, When a release goes out, Then the command and all plugins whose code it holds do", () => {
  const family = ["workit-antigravity", "workit-claude-code", "workit-cli", "workit-codex"];
  for (const changed of family) {
    const root = released(changed);
    const shipped = (programTargets: string[]) =>
      publishChanged({ root, fromTag: "workit-dev-v1.0.0", dryRun: true, programTargets })
        .published;
    expect(shipped([]), changed).toEqual([changed]);
    expect(shipped(["linux-x64"]).toSorted(), changed).toEqual(family);
  }
  const other = released("workit-opencode");
  expect(
    publishChanged({
      root: other,
      fromTag: "workit-dev-v1.0.0",
      dryRun: true,
      programTargets: ["linux-x64"],
    }).published,
  ).toEqual(["workit-opencode"]);
});

const PROGRAM = programPackage(programTarget());
const install = (name: string): NodeJS.ProcessEnv => {
  const home = path.join(scratch, name);
  return {
    HOME: home,
    PATH: process.env.PATH,
    WORKIT_INSTALL_ROOT: path.join(home, "install"),
    WORKIT_STATE_DIR: path.join(home, "state"),
    WORKIT_NODE: put(path.join(home, "node/bin/node"), "", 0o755),
  };
};

test("Given an older CLI that installed this one, When this one goes on, Then the launcher it left starts the program", async () => {
  const env = install("older");
  put(path.join(env.HOME!, "node/lib/node_modules/npm/bin/npm-cli.js"), "");
  put(path.join(env.HOME!, "node/bin/node_modules/npm/bin/npm-cli.js"), "");
  const root = env.WORKIT_INSTALL_ROOT!;
  const { launcher } = writeLaunchers({ env, installNode: "" });
  put(path.join(root, "versions/9.0.0/node_modules", PROGRAM, "bin", programFile()), "");
  symlinkSync(path.join(root, "versions/9.0.0"), path.join(root, "current"), "junction");
  const before = readFileSync(launcher, "utf8");
  nameProgram({ ...env, WORKIT_PROGRAM: "0" });
  expect(readFileSync(launcher, "utf8")).toBe(before);
  // As the older one calls it, and as this one is called by hand.
  const upgrade = (extra: NodeJS.ProcessEnv) =>
    runUpgradeCommand(["--yes", "--hosts=none"], {
      env: { ...env, WORKIT_PROGRAM: "1", ...extra },
      home: env.HOME,
      out: { write: () => true },
      run: () => ({ status: 1, stdout: "" }),
      doctor: () => ({ checks: [] }),
    });
  await upgrade({});
  expect(readFileSync(launcher, "utf8")).toBe(before);
  expect(await upgrade({ WORKIT_UPGRADE_CONTINUE: "[]" })).toBe(0);
  expect(readFileSync(launcher, "utf8")).toContain("--program-version");
});

test("Given an upgrade, Then npm keeps no copy of the program in its cache, and after npx it takes the one it has", async () => {
  const ran = async (extra: NodeJS.ProcessEnv) => {
    const env = { ...install("cache"), ...extra };
    let seen: string[] = [];
    await installOwned("9.0.0", {
      env,
      node: { node: "node", npmCli: "npm", version: null },
      run: async (_command, args) => {
        seen = args;
        return { status: 1, stdout: "" };
      },
    });
    return seen.includes("--cache");
  };
  expect(await ran({ WORKIT_PROGRAM: "1" })).toBe(true);
  expect(await ran({ WORKIT_PROGRAM: "1", npm_command: "exec" })).toBe(false);
  expect(await ran({ WORKIT_PROGRAM: "0" })).toBe(false);
});

/** scripts/install.sh with a `curl` that gives the program's package as `pack` makes it. */
const installSh = (name: string, pack: (file: string) => string, body = "exit 3"): string[] => {
  const dir = path.join(scratch, `sh ${name}`);
  const files = path.join(dir, "files");
  const program = put(
    path.join(files, "good/package/bin/workit-program"),
    `#!/bin/sh\n${body}\n`,
    0o755,
  );
  spawnSync(
    "tar",
    ["-czf", path.join(files, "good.tgz"), "-C", path.join(files, "good"), "package"],
    {
      timeout: 30_000,
    },
  );
  put(
    path.join(dir, "bin/curl"),
    `#!/bin/sh
for a; do [ "$p" = -o ] && o=$a; p=$a; done
case $a in
  */latest) echo '{"version":"9.0.0"}' ;;
  */program-*) ${pack(path.join(files, "good.tgz"))} ;;
  *) cp '${path.join(files, "good.tgz")}' "$o" ;;
esac
`,
    0o755,
  );
  expect(program).toContain("workit-program");
  const run = spawnSync("sh", [path.join(REPO_ROOT, "scripts/install.sh")], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, HOME: dir, TMPDIR: dir },
  });
  expect(run.status, run.stdout).not.toBe(0);
  return run.stderr.trim().split("\n");
};

test.if(process.platform !== "win32" && !new Bun.Glob("ld-musl-*").scanSync("/lib").next().value)(
  "Given install.sh and a package that is not there, is no package or does not start, Then one line says so and what to do",
  () => {
    const cases: Record<string, [(file: string) => string, RegExp]> = {
      missing: [() => "exit 22", /has no @workit-dev\/program-/],
      "a sign-in page": [() => `echo '<html>' >"$o"`, /is no package/],
      "does not start": [(file) => `cp '${file}' "$o"`, /does not start in/],
    };
    for (const [name, [pack, says]] of Object.entries(cases)) {
      const lines = installSh(name, pack);
      expect(lines, name).toHaveLength(1);
      expect(lines[0], name).toMatch(says);
      expect(lines[0], name).toContain("Install Node 24 or newer and run: npx");
    }
    // It installs itself, and the command that it leaves does not start.
    const lines = installSh("no command", (file) => `cp '${file}' "$o"`, "exit 0");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/it is installed, and .*\.local\/bin\/workit does not start/);
  },
);
