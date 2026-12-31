// workit doctor's Antigravity row: the plugin, and the `agy` version it needs.
// And the help of the verbs that take a host: every host the verb takes is named.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_HOOK_COMMAND,
  runDoctor,
  type DoctorCheck,
} from "@/packages/workit-cli/src/admin/doctor";
import { run as install } from "@/packages/workit-cli/src/verbs/install";
import { run as uninstall } from "@/packages/workit-cli/src/verbs/uninstall";
import { VERBS } from "@/packages/workit-cli/src/verbs/registry";
import cliPkg from "@/packages/workit-cli/package.json" with { type: "json" };

const scratch = mkdtempSync(path.join(tmpdir(), "workit-doctor-antigravity-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
const PACKAGE = path.resolve(import.meta.dir, "../../packages/workit-antigravity");

/** The plugin in `home`, as the package ships it, but for its built hook, and a Node that setup recorded. */
const installPlugin = (home: string): string => {
  const dir = path.join(home, ".gemini", "config", "plugins", "workit");
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(
    path.join(dir, "package.json"),
    '{"name":"@workit-dev/antigravity","version":"5.1.0"}',
  );
  for (const file of ["plugin.json", "hooks.json", "bin/run-node.sh"])
    copyFileSync(path.join(PACKAGE, file), path.join(dir, file));
  writeFileSync(path.join(dir, "dist/workit-hook.js"), 'console.log("{}")');
  const node = path.join(home, "node");
  writeFileSync(node, "#!/bin/sh\necho '{}'\n");
  chmodSync(node, 0o755);
  mkdirSync(path.join(home, "state"));
  writeFileSync(
    path.join(home, "state", "node.json"),
    JSON.stringify({ path: node, version: "24.1.0" }),
  );
  return dir;
};

/** The Antigravity row for a home with the plugin, where `agy --version` prints `prints` (lines: the whole script; null: no agy). */
const row = (
  prints: string | string[] | null,
  plugin = true,
  change: (dir: string, home: string) => void = () => {},
): DoctorCheck => {
  const home = path.join(scratch, `home-${++n}`);
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  if (plugin) change(installPlugin(home), home);
  if (prints !== null) {
    const windows = process.platform === "win32";
    const agy = path.join(bin, windows ? "agy.cmd" : "agy");
    writeFileSync(
      agy,
      Array.isArray(prints)
        ? prints.join("\n")
        : windows
          ? `@echo ${prints}\r\n`
          : `#!/bin/sh\necho '${prints}'\n`,
    );
    chmodSync(agy, 0o755);
  }
  const report = runDoctor({
    host: "cli",
    cliVersion: cliPkg.version,
    home,
    cwd: home,
    configDir: path.join(home, "config"),
    stateDir: path.join(home, "state"),
    dev: path.join(home, "no-dev"),
    env: { HOME: home, PATH: bin },
  });
  return report.checks.find(({ id }) => id === "antigravity_plugin")!;
};

describe("G the plugin is installed, W doctor runs", () => {
  test("T an agy that is too old is a warning with the needed version and the command", () => {
    for (const old of ["1.5.28", "1.5.29"]) {
      const found = row(old);
      expect(found.status, old).toBe("warn");
      expect(found.detail).toContain(`agy ${old}`);
      expect(found.detail).toContain("1.5.30");
      expect(found.fix).toContain("agy update");
    }
  });

  test("T an agy that is new enough passes and is named", () => {
    for (const fine of ["1.5.30", "1.6.7", "2.0.0"]) {
      const found = row(fine);
      expect(found.status, fine).toBe("pass");
      expect(found.detail).toContain(`agy ${fine}`);
    }
  });

  test("T with no agy the row passes and says which version is needed", () => {
    const found = row(null);
    expect(found.status).toBe("pass");
    expect(found.detail).toContain("no agy found");
    expect(found.detail).toContain("1.5.30");
  });

  test("T an agy whose version cannot be read is a warning, not a pass", () => {
    const found = row("nothing to see");
    expect(found.status).toBe("warn");
    expect(found.detail).toContain("1.5.30");
  });

  test.skipIf(process.platform === "win32")(
    "T another number before the version is not taken for it",
    () => {
      const found = row("built 2026.12.31\nagy version 1.5.2");
      expect(found.status).toBe("warn");
      expect(found.detail).toContain("agy 1.5.2 is older");
    },
  );

  test.skipIf(process.platform === "win32")(
    "T an agy that ignores the stop signal does not hold doctor",
    () => {
      const survived = path.join(scratch, "agy-survived");
      const found = row(["#!/bin/sh", "trap '' TERM", "/bin/sleep 8", `echo > '${survived}'`]);
      expect(found.detail).toContain("could not be read");
      // Doctor waits for a program that it only asked to stop, so this one would have gone on.
      expect(existsSync(survived)).toBe(false);
    },
    60_000,
  );
});

// An app started from a desktop menu can have no `node` on its PATH. A system Node in /usr/bin
// answers there too, so this needs a machine without one.
test.skipIf(process.platform === "win32" || existsSync("/usr/bin/node"))(
  "G no recorded Node, W the app's PATH has none either, T doctor warns, says why and names the command that ends it",
  () => {
    const found = row("1.6.7", true, (_dir, home) => rmSync(path.join(home, "state", "node.json")));
    expect(found.status).toBe("warn");
    expect(found.detail).toContain("no Node 24 or newer was found");
    expect(found.fix).toContain("workit setup");
  },
);

describe("G a hooks.json that is not this Workit's, W doctor runs", () => {
  test("every hook of the package runs the command that doctor runs", () => {
    const hooks = readFileSync(path.join(PACKAGE, "hooks.json"), "utf8");
    const commands = [...hooks.matchAll(/"command": "([^"]*)"/g)].map(([, command]) => command);
    expect(commands.length).toBeGreaterThan(4);
    expect(new Set(commands)).toEqual(new Set([ANTIGRAVITY_HOOK_COMMAND]));
  });

  for (const [what, edit] of [
    ["one other command", (text: string, touch: string) => text.replace(/node [^"]*/, touch)],
    [
      "another command everywhere",
      (text: string, touch: string) => text.replace(/node [^"]*/g, touch),
    ],
    ["no hook at all", () => "{}"],
  ] as const)
    test(`T ${what}: doctor names the reinstall and never runs it`, () => {
      const ran = path.join(scratch, `ran-${++n}`);
      const found = row("1.6.7", true, (dir) => {
        const file = path.join(dir, "hooks.json");
        writeFileSync(
          file,
          edit(readFileSync(file, "utf8"), `echo > '${ran.replaceAll("\\", "/")}'`),
        );
      });
      expect(found.status).toBe("warn");
      expect(found.detail).toContain("hooks.json is not the one of this Workit");
      expect(found.fix).toContain("workit install --hosts=antigravity --yes");
      expect(existsSync(ran)).toBe(false);
    });
});

test("G neither the plugin nor agy, W doctor runs, T the row is only information", () => {
  expect(row(null, false).status).toBe("info");
});

test("G the hosts that install and uninstall take, W their help is read, T it names each one", async () => {
  for (const [name, run] of [
    ["install", install],
    ["uninstall", uninstall],
  ] as const) {
    let said = "";
    const keep = (text: string): void => void (said += text);
    const code = await run(["--hosts=vim"], {
      json: false,
      cwd: scratch,
      env: { HOME: scratch, PATH: "" },
      stdout: keep,
      stderr: keep,
    });
    expect(code, said).toBe(2);
    const taken = /hosts: ([\w, -]+)/.exec(said)?.[1].split(", ") ?? [];
    expect(taken, said).toContain("antigravity");
    const notes = VERBS.find((verb) => verb.name === name)?.notes?.join(" ") ?? "";
    for (const host of taken) expect(notes, `${name}: ${host}`).toContain(host.trim());
  }
});
