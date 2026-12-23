// Uninstall and upgrade take only the entries Workit wrote, and give an edited
// file back with the owner, group and mode it had.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyUninstall, planUninstall } from "@/packages/workit-cli/src/admin/uninstall";
import { retireHosts } from "@/packages/workit-cli/src/upgrade/retired-hosts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const seed = (file: string, content: string) => {
  const home = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-uninstall-foreign-")));
  homes.push(home);
  const target = path.join(home, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  const paths = {
    home,
    env: { HOME: home, USERPROFILE: home },
    stateDir: path.join(home, "state"),
  };
  return { target, paths };
};

type Paths = ReturnType<typeof seed>["paths"];
const RUNS: Record<string, (paths: Paths) => void> = {
  uninstall: (paths) => {
    expect(applyUninstall(planUninstall(paths), paths).ok).toBe(true);
  },
  upgrade: (paths) => {
    expect(retireHosts(paths).filter((row) => row.status === "failed")).toEqual([]);
  },
};

const PI = ".pi/config.json";
const OWN = {
  extensions: [
    "/home/alice/workit-notes/ext.js",
    "/home/alice/packages/workit-pi/dist/mine.js",
    "/home/alice/my-packages/workit-pi/dist/workit.js",
    "npm:pi-workit-theme",
    "npm:@workit-dev/pi-extra",
    { path: "/opt/workit/a.js" },
  ],
  skills: ["/home/alice/workit/skills", "/home/alice/packages/workit-pi/skills/mine"],
  pi: { extensions: ["/srv/workit/tool.js"] },
};

for (const [name, run] of Object.entries(RUNS)) {
  test(`Given a Pi config with only the user's entries that name workit, When ${name} runs, Then the file keeps every byte`, () => {
    const odd = JSON.stringify(OWN, null, 3);
    const { target, paths } = seed(PI, odd);
    run(paths);
    expect(readFileSync(target, "utf8")).toBe(odd);
  });

  test(`Given Workit's Pi entries beside the user's, When ${name} runs, Then only Workit's leave`, () => {
    const { target, paths } = seed(
      PI,
      text({
        extensions: [
          "/home/alice/src/workit/packages/workit-pi/dist/workit.js",
          "C:\\src\\workit\\packages\\workit-pi\\dist\\workit.js",
          "packages/workit-pi/dist/workit.js",
          "../workit/packages/workit-pi/dist/workit.js",
          "~/src/workit/packages/workit-pi/dist/workit.js",
          "file:///home/alice/src/workit/packages/workit-pi/dist/workit.js",
          "/home/alice/src/workit//packages//workit-pi/dist/workit.js",
          "npm:@workit-dev/pi@2.1.0",
          "npm:@brainervirus/workit-pi",
          ...OWN.extensions,
        ],
        skills: [
          "/home/alice/src/workit/packages/workit-pi/skills",
          "~/src/workit/packages/workit-pi/skills/",
          ...OWN.skills,
        ],
        pi: { extensions: ["npm:@workit-dev/pi", ...OWN.pi.extensions] },
      }),
    );
    run(paths);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(OWN);
  });
}

const OPENCODE = ".config/opencode/opencode.json";

test("Given an OpenCode config with the old package name, When uninstall runs, Then only that entry leaves", () => {
  const mine = [
    "@brainervirus/other",
    "@brainervirus/workit-opencode-extra",
    "file:///x/node_modules/@brainervirus/workit-opencode-extra",
  ];
  for (const old of [
    "@brainervirus/workit-opencode",
    "@brainervirus/workit-opencode@14.6.1",
    "file:///x/node_modules/@brainervirus/workit-opencode",
    "file:///x/node_modules/@brainervirus/workit-opencode/dist/plugin.js",
  ]) {
    const { target, paths } = seed(
      OPENCODE,
      text({ model: "m", plugin: [mine[0], old, ...mine.slice(1)] }),
    );
    RUNS.uninstall(paths);
    expect(readFileSync(target, "utf8"), old).toBe(text({ model: "m", plugin: mine }));
  }
});

/** A group of this user's that a new file does not get; none on Windows or with one group only. */
const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());

test.skipIf(otherGroup === undefined)(
  "Given a config file with another group and mode, When uninstall edits it, Then both stay",
  () => {
    const { target, paths } = seed(OPENCODE, text({ plugins: ["@workit-dev/opencode", "mine"] }));
    chownSync(target, -1, otherGroup!);
    chmodSync(target, 0o640);
    const before = statSync(target);
    RUNS.uninstall(paths);
    const after = statSync(target);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ plugins: ["mine"] });
    expect(after.ino).not.toBe(before.ino);
    expect([after.uid, after.gid, after.mode & 0o777]).toEqual([before.uid, otherGroup!, 0o640]);
  },
);
