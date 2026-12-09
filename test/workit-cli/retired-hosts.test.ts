// Workit 3 drops Cursor and Pi. `workit upgrade` removes what an older Workit
// installed for them (one `removed` row per host), a malformed host file is
// reported and left alone, `workit uninstall --hosts=cursor|pi` still cleans a
// leftover, and setup/sessions refuse the retired names. HOME is a temp dir:
// never the real ~/.cursor or ~/.pi.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURSOR_ALLOW } from "@/packages/workit-cli/src/admin/host-permissions";
import { applyUninstall, planUninstall } from "@/packages/workit-cli/src/admin/uninstall";
import { runUpgradeCommand, type HostProcess } from "@/packages/workit-cli/src/upgrade";
import { run as sessionsVerb } from "@/packages/workit-cli/src/verbs/sessions";
import { run as setupVerb } from "@/packages/workit-cli/src/verbs/setup";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const scratch = mkdtempSync(path.join(realpathSync(os.tmpdir()), "wk-retired-hosts-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let homes = 0;
const world = () => {
  const home = path.join(scratch, `home-${++homes}`);
  mkdirSync(path.join(home, ".config", "workit"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    WORKIT_UPDATE_CHECK: "0",
  };
  const write = (rel: string, value: unknown) => {
    const file = path.join(home, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
    return file;
  };
  const read = (rel: string): unknown => JSON.parse(readFileSync(path.join(home, rel), "utf8"));
  return { home, env, write, read };
};

const pluginDir = (home: string) => path.join(home, ".cursor", "plugins", "local", "workit");

/** What an older Workit's Cursor install left: plugin dir, settings, MCP entry, permission block. */
const cursorInstall = (w: ReturnType<typeof world>) => {
  w.write(".cursor/plugins/local/workit/package.json", {
    name: "@workit-dev/cursor",
    version: "2.40.0",
  });
  w.write(".cursor/settings.json", {
    enabled_plugins: { workit: true, other: true },
    plugin_dirs: [pluginDir(w.home)],
  });
  w.write(".cursor/mcp.json", {
    mcpServers: {
      workit: {
        command: "npx",
        args: ["--package=@workit-dev/cursor@latest", "workit-cursor-mcp"],
      },
      mine: { command: "my-server" },
    },
  });
  w.write(".cursor/cli-config.json", { permissions: { allow: [...CURSOR_ALLOW, "Shell(ls)"] } });
  w.write(".cursor/rules/mine.mdc", "my own rule\n");
};

/** What an older Workit's Pi install left: the package entry and Pi's npm copy of it. */
const piInstall = (w: ReturnType<typeof world>) => {
  w.write(".pi/agent/settings.json", { packages: ["npm:@workit-dev/pi", "npm:pi-other"] });
  w.write(".pi/agent/npm/node_modules/@workit-dev/pi/package.json", {
    name: "@workit-dev/pi",
    version: "2.40.0",
  });
};

const upgrade = async (w: ReturnType<typeof world>) => {
  const out: string[] = [];
  const code = await runUpgradeCommand(["--hosts=none", "--yes"], {
    home: w.home,
    env: w.env,
    run: (command, args) =>
      command === "npm" && args[0] === "view"
        ? { status: 0, stdout: "3.0.0\n" }
        : { status: 0, stdout: "" },
    processes: (): HostProcess[] => [],
    confirm: async () => true,
    doctor: () => ({ checks: [] }),
    out: { write: (text: string) => void out.push(text) },
  });
  const text = out.join("");
  return {
    code,
    text,
    rows: (host: string) => text.split("\n").filter((line) => line.trim().startsWith(`${host} `)),
  };
};

const io = (w: ReturnType<typeof world>) => {
  const out: string[] = [];
  return {
    out,
    io: {
      json: true,
      cwd: w.home,
      env: w.env,
      stdout: (text: string) => void out.push(text),
      stderr: (text: string) => void out.push(text),
    },
  };
};

const posix = process.platform === "win32" ? test.skip : test;

describe("workit upgrade on a machine with a retired host's install", () => {
  posix(
    "Given a Workit Cursor install, When workit upgrade runs, Then it is removed with one cursor row while a foreign MCP server and the user's rules stay",
    async () => {
      const w = world();
      cursorInstall(w);
      const { code, rows } = await upgrade(w);
      expect(code).toBe(0);
      expect(rows("cursor")).toHaveLength(1);
      expect(rows("cursor")[0]).toMatch(/^\s+cursor\s+removed\s+Cursor support ended in Workit 3/u);
      expect(existsSync(pluginDir(w.home))).toBe(false);
      expect(w.read(".cursor/mcp.json")).toEqual({
        mcpServers: { mine: { command: "my-server" } },
      });
      expect(w.read(".cursor/settings.json")).toEqual({
        enabled_plugins: { other: true },
        plugin_dirs: [],
      });
      expect(w.read(".cursor/cli-config.json")).toEqual({ permissions: { allow: ["Shell(ls)"] } });
      expect(readFileSync(path.join(w.home, ".cursor/rules/mine.mdc"), "utf8")).toBe(
        "my own rule\n",
      );
    },
  );

  posix(
    "Given a malformed ~/.cursor/settings.json, When workit upgrade runs, Then it names the file, leaves it unchanged and the upgrade succeeds",
    async () => {
      const w = world();
      cursorInstall(w);
      const settings = w.write(".cursor/settings.json", "{ not json");
      const { code, rows } = await upgrade(w);
      expect(code).toBe(0);
      expect(rows("cursor")).toHaveLength(1);
      expect(rows("cursor")[0]).toMatch(/skipped/u);
      expect(rows("cursor")[0]).toContain(settings);
      expect(readFileSync(settings, "utf8")).toBe("{ not json");
      expect(existsSync(pluginDir(w.home))).toBe(true);
    },
  );

  posix(
    "Given a Workit Pi install, When workit upgrade runs, Then it is removed with one pi row and another Pi package stays",
    async () => {
      const w = world();
      piInstall(w);
      const { code, rows } = await upgrade(w);
      expect(code).toBe(0);
      expect(rows("pi")).toHaveLength(1);
      expect(rows("pi")[0]).toMatch(/^\s+pi\s+removed\s+Pi support ended in Workit 3/u);
      expect(w.read(".pi/agent/settings.json")).toEqual({ packages: ["npm:pi-other"] });
      expect(existsSync(path.join(w.home, ".pi/agent/npm/node_modules/@workit-dev/pi"))).toBe(
        false,
      );
    },
  );

  posix(
    "Given no Cursor or Pi install, When workit upgrade runs, Then it prints no row for them",
    async () => {
      const w = world();
      const { rows } = await upgrade(w);
      expect(rows("cursor")).toEqual([]);
      expect(rows("pi")).toEqual([]);
    },
  );
});

describe("workit uninstall still cleans a leftover retired-host install", () => {
  for (const [host, install] of [
    ["cursor", cursorInstall],
    ["pi", piInstall],
  ] as const)
    posix(
      `Given a leftover ${host} install, When uninstall runs for ${host}, Then nothing of Workit's is left`,
      () => {
        const w = world();
        install(w);
        const plan = planUninstall({ home: w.home, env: w.env });
        const hostPlan = plan.hosts.find((entry) => entry.host === host)!;
        expect(hostPlan.installed).toBe(true);
        const result = applyUninstall({ hosts: [hostPlan] }, { home: w.home, env: w.env });
        expect(result.ok).toBe(true);
        const again = planUninstall({ home: w.home, env: w.env }).hosts.find(
          (entry) => entry.host === host,
        )!;
        expect(again.installed).toBe(false);
      },
    );
});

describe("the retired host names are refused", () => {
  for (const host of ["cursor", "pi"])
    test(`Given workit setup --hosts=${host}, Then it exits invalid_input naming the supported hosts`, async () => {
      const w = world();
      const { out, io: verbIo } = io(w);
      const code = await setupVerb([`--hosts=${host}`, "--dry-run"], verbIo);
      expect(code).not.toBe(0);
      const text = out.join("");
      expect(text).toContain("invalid_input");
      for (const supported of ["claude-code", "codex", "opencode"])
        expect(text).toContain(supported);
    });

  test("Given workit sessions list --host cursor, Then it exits invalid_input naming the supported hosts", async () => {
    const w = world();
    const { out, io: verbIo } = io(w);
    const code = await sessionsVerb(["list", "--host", "cursor"], verbIo);
    expect(code).not.toBe(0);
    const text = out.join("");
    expect(text).toContain("invalid_input");
    expect(text).toContain("claude-code, codex, opencode");
  });
});
