// workit doctor's row for T3 Code: which of its agents have Workit.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import cliPkg from "@/packages/workit-cli/package.json" with { type: "json" };

const scratch = mkdtempSync(path.join(tmpdir(), "workit-doctor-t3-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
/** The Codex plugin in a config folder, as Codex keeps it. */
const putCodexPlugin = (codexHome: string) => {
  const root = path.join(codexHome, "plugins", "cache", "workit", "workit", "5.1.0");
  const repository = "https://github.com/BrainerVirus/workit";
  put(
    path.join(root, ".codex-plugin", "plugin.json"),
    JSON.stringify({ name: "workit", version: "5.1.0", repository }),
  );
};
/** A machine with the commands of these agents; `providerInstances` as T3 Code writes them, null: it never ran. */
const row = (
  agents: string[],
  providerInstances: ((home: string) => object) | null,
  change: (home: string) => void = () => {},
) => {
  const home = path.join(scratch, `home-${++n}`);
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  for (const agent of agents) {
    const file = path.join(bin, process.platform === "win32" ? `${agent}.cmd` : agent);
    writeFileSync(
      file,
      process.platform === "win32" ? "@echo 1.0.0\r\n" : "#!/bin/sh\necho 1.0.0\n",
    );
    chmodSync(file, 0o755);
  }
  if (providerInstances)
    put(
      path.join(home, ".t3", "userdata", "settings.json"),
      JSON.stringify({ providerInstances: providerInstances(home) }),
    );
  change(home);
  return runDoctor({
    host: "cli",
    cliVersion: cliPkg.version,
    home,
    cwd: home,
    configDir: path.join(home, "config"),
    stateDir: path.join(home, "state"),
    dev: path.join(home, "no-dev"),
    env: { HOME: home, PATH: bin },
  }).checks.find(({ id }) => id === "t3_code");
};

describe("Given workit doctor", () => {
  test("When T3 Code never ran here, Then it has no row", () => {
    expect(row(["claude", "codex"], null)).toBeUndefined();
  });
  test("When one of its agents lacks Workit, Then the row names both, with the fix", () => {
    const found = row(
      ["claude", "codex"],
      () => ({}),
      (home) => putCodexPlugin(path.join(home, ".codex")),
    )!;
    expect(found.status).toBe("warn");
    expect(found.detail).toBe("threads of T3 Code with Workit: Codex; without it: Claude Code");
    expect(found.fix).toBe("workit install --hosts=claude-code --yes");
  });
  test("When a second account has a config folder of its own, Then that one is looked at", () => {
    const found = row(
      ["codex"],
      (home) => ({
        codex: { driver: "codex", config: {} },
        work: { driver: "codex", config: { homePath: "~/codex-work" } },
        old: { driver: "codex", enabled: false, config: { homePath: path.join(home, "old") } },
      }),
      (home) => putCodexPlugin(path.join(home, ".codex")),
    )!;
    const dir = path.join(scratch, `home-${n}`) + "/codex-work";
    expect(found.detail).toBe(`threads of T3 Code with Workit: Codex; without it: Codex (${dir})`);
    expect(found.fix).toBe(`workit install --hosts=codex --yes, with CODEX_HOME set to ${dir}`);
  });
  test("When every agent that is on has Workit, or none is here, Then there is nothing to do", () => {
    const off = () => ({
      claude: { driver: "claudeAgent", enabled: false },
      agy: { driver: "antigravity", config: { enabled: false } },
    });
    const all = row(["claude", "codex", "agy"], off, (home) =>
      putCodexPlugin(path.join(home, ".codex")),
    )!;
    expect(all).toEqual({
      id: "t3_code",
      status: "pass",
      detail: "threads of T3 Code with Workit: Codex",
    });
    expect(row([], off)?.status).toBe("info");
  });
  test("When OpenCode or Antigravity is here, Then it counts only once the person turned it on there", () => {
    const agents = ["opencode", "agy"];
    expect(row(agents, () => ({}))?.status).toBe("info");
    const added = { a: { driver: "opencode" }, b: { driver: "antigravity", config: {} } };
    expect(row(agents, () => added)?.status).toBe("info");
    const on = {
      a: { driver: "opencode", enabled: true },
      b: { driver: "antigravity", config: { enabled: true } },
    };
    expect(row(agents, () => on)?.detail).toBe(
      "threads of T3 Code without it: OpenCode, Antigravity",
    );
  });
});
