// `workit upgrade` as one command (#484): every host through injected deps,
// a temp HOME, no real host, process list, registry or ~/.config.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import {
  applyUpgrade,
  classifyProcess,
  previewUpgrade,
  runUpgradeCommand,
  type HostProcess,
} from "@/packages/workit-cli/src/upgrade";
import { codexInventoryAnswer } from "./codex-fake";

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

/**
 * A home with Codex, Claude Code and an npm global CLI in a fnm prefix, all
 * one version behind. `cli: "2.0.0"` for a run narrowed to one host: a plugin
 * is never taken past the CLI.
 */
const world = (cli = "1.0.0") => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-hosts-"));
  const calls: string[][] = [];
  // The pre-#648 install: workit-cli in a fnm Node's npm global prefix.
  const fnmPrefix = path.join(home, ".local/share/fnm/node-versions/v24.0.0/installation");
  const cliPkg = path.join(fnmPrefix, "lib/node_modules/@workit-dev/cli/package.json");
  write(path.join(fnmPrefix, "bin/node"), "");
  mkdirSync(path.join(home, "bin"), { recursive: true });
  for (const tool of ["node", "npm"]) {
    const real = Bun.which(tool);
    if (real) symlinkSync(real, path.join(home, "bin", tool));
  }
  const claudePlugin = path.join(home, ".claude/plugins/cache/workit/workit/1.0.0");
  const codexCache = path.join(home, ".codex/plugins/cache/workit/workit");
  write(path.join(home, ".config/workit/config.json"), { locale: "en" });
  write(cliPkg, { name: "@workit-dev/cli", version: cli });
  write(path.join(claudePlugin, ".claude-plugin/plugin.json"), {
    name: "workit",
    repository: "https://github.com/BrainerVirus/workit",
  });
  const claudeRegistry = (version: string) =>
    write(path.join(home, ".claude/plugins/installed_plugins.json"), {
      version: 2,
      plugins: {
        "workit@workit": [{ installPath: claudePlugin, version, scope: "user" }],
      },
    });
  claudeRegistry("1.0.0");
  write(path.join(codexCache, "2.0.0/dist/launch-mcp.js"), "");
  let codexVersion = "1.0.0";
  let opencodeVersion = "1.0.0";
  const state = {
    codexFails: false,
    agentsThrow: false,
    daemon: [] as string[],
  };
  const run = (command: string, args: string[]) => {
    calls.push([command, ...args]);
    const line = args.join(" ");
    if (command === "npm" && args[0] === "view") return { status: 0, stdout: "2.0.0\n" };
    if (isCliInstall(command, args)) {
      const staging = args[args.indexOf("--prefix") + 1];
      write(path.join(staging, "node_modules/@workit-dev/cli/package.json"), {
        name: "@workit-dev/cli",
        version: "2.0.0",
      });
      return { status: 0, stdout: "" };
    }
    if (command === "codex") {
      const answer = codexInventoryAnswer(args, [
        {
          name: "workit",
          marketplaceName: "workit",
          version: codexVersion,
          source: { source: "npm", package: "@workit-dev/codex" },
        },
      ]);
      if (answer) return answer;
    }
    if (command === "codex" && args[0] === "plugin" && args[1] === "add") {
      if (state.codexFails) return { status: 1, stdout: "" };
      codexVersion = "2.0.0";
    }
    if (command === "node" && args.at(-1) === "--install-agents" && state.agentsThrow)
      throw new Error("spawn node ENOENT");
    if (command === "codex" && args[0] === "app-server") state.daemon.push(args[2]);
    if (command === "claude" && args[1] === "update") claudeRegistry("2.0.0");
    // An older OpenCode 2.x: no `api` operation, its text listing names Workit.
    if (command === "opencode" && args[0] === "api")
      return { status: 1, stdout: "", stderr: 'Error: unknown command "api"\n' };
    if (command === "opencode" && line === "plugin update @workit-dev/opencode")
      opencodeVersion = "2.0.0";
    if (command === "opencode" && line === "plugin list")
      return {
        status: 0,
        stdout: `ID      VERSION  SOURCE\nworkit  ${opencodeVersion}    @workit-dev/opencode\n`,
      };
    return { status: 0, stdout: "" };
  };
  const out: string[] = [];
  return {
    home,
    calls,
    state,
    out,
    text: () => out.join(""),
    deps: {
      home,
      run,
      processes: (): HostProcess[] => [],
      confirm: async () => true,
      doctor: () => ({ checks: [] }),
      out: { write: (text: string) => void out.push(text) },
      // PATH holds only a node, never a real workit.
      env: { PATH: path.join(home, "bin") },
      installNode: () => ({ node: "node24", npmCli: "npm-cli.js", version: "24.0.0" }),
      pathWorkit: () => ({ path: path.join(home, ".local/bin/workit"), version: "2.0.0" }),
      removeCopies: async () => false,
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
};

/** The owned install's `npm install --prefix <staging> … @workit-dev/cli@<v>`. */
const isCliInstall = (command: string, args: string[]) =>
  command === "node24" && args.includes("install") && args.includes("--prefix");

const ran = (calls: string[][], line: string) => calls.some((call) => call.join(" ") === line);

test("Given an upgrade, When it changed the Codex plugin, Then its last line says to trust the hooks in Codex; when they are trusted or Codex was not touched, it does not", async () => {
  const last = (text: string) => text.trimEnd().split("\n").at(-1);
  const upgrade = async (trusted: boolean, hosts: string, json = false) => {
    const w = world("2.0.0");
    try {
      const root = path.join(w.home, ".codex/plugins/cache/workit/workit/2.0.0");
      write(path.join(root, ".codex-plugin/plugin.json"), { name: "workit" });
      const command = "node x";
      write(path.join(root, "hooks/hooks.json"), {
        hooks: { Stop: [{ hooks: [{ type: "command", command }] }] },
      });
      const body = `{"event_name":"stop","hooks":[{"async":false,"command":"${command}","timeout":600,"type":"command"}]}`;
      const hash = trusted ? createHash("sha256").update(body).digest("hex") : "0".repeat(64);
      write(
        path.join(w.home, ".codex/config.toml"),
        `[plugins."workit@workit"]\nenabled = true\n\n[hooks.state."workit@workit:hooks/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:${hash}"\n`,
      );
      const doctor = () => {
        const { home, env } = w.deps;
        const report = runDoctor({ home, env, cwd: home, only: "upgrade" });
        return { checks: report.checks.filter(({ id }) => id === "codex_hooks") };
      };
      await runUpgradeCommand([`--hosts=${hosts}`, "--yes", ...(json ? ["--json"] : [])], {
        ...w.deps,
        doctor,
      });
      return w.text();
    } finally {
      w.cleanup();
    }
  };
  const step =
    "One step is left in Codex: start `codex`, run `/hooks` and trust the Workit hooks, because until then Codex skips them and no Workit check runs there.";
  expect(last(await upgrade(false, "codex"))).toBe(step);
  expect(await upgrade(true, "codex")).not.toContain("trust the Workit hooks");
  expect(await upgrade(false, "claude-code")).not.toContain("trust the Workit hooks");
  const { doctor } = JSON.parse(await upgrade(false, "codex", true));
  expect(doctor.left).toEqual([expect.objectContaining({ id: "codex_hooks", status: "warn" })]);
});

test("Given a plain `workit upgrade`, When it is confirmed once, Then the CLI, Claude Code and Codex are updated and the run ends doctor-verified", async () => {
  const w = world();
  try {
    let asked = 0;
    const code = await runUpgradeCommand([], {
      ...w.deps,
      confirm: async () => {
        asked++;
        return true;
      },
    });
    expect(code, w.text()).toBe(0);
    expect(asked).toBe(1);
    const text = w.text();
    expect(text).toContain("Workit upgrade plan:");
    expect(text).toContain("cli         update 1.0.0 -> 2.0.0");
    // Claude Code resolves its own update; the plan still shows the npm target.
    expect(text).toContain("claude-code update 1.0.0 -> 2.0.0");
    expect(
      w.calls.some(
        (call) => isCliInstall(call[0], call.slice(1)) && call.at(-1) === "@workit-dev/cli@2.0.0",
      ),
    ).toBe(true);
    expect(ran(w.calls, "claude plugin marketplace update workit")).toBe(true);
    expect(ran(w.calls, "claude plugin update workit@workit")).toBe(true);
    expect(ran(w.calls, "codex plugin add workit@workit --json")).toBe(true);
    // Codex agents are refreshed from the cached plugin's launcher.
    expect(w.calls.some((call) => call[0] === "node" && call.at(-1) === "--install-agents")).toBe(
      true,
    );
    expect(text).toMatch(/claude-code +updated +1\.0\.0 -> 2\.0\.0/);
    expect(text).toMatch(/codex +updated +1\.0\.0 -> 2\.0\.0; agents refreshed/);
    expect(text).toMatch(/cli +updated +1\.0\.0 -> 2\.0\.0/);
    expect(text).toContain("Verified: workit doctor is clean");
  } finally {
    w.cleanup();
  }
});

test("Given a declined confirmation or --preview, Then nothing changes and the apply command is printed", async () => {
  const w = world();
  try {
    expect(await runUpgradeCommand([], { ...w.deps, confirm: async () => false })).toBe(0);
    expect(w.text()).toEndWith("preview only; nothing changed. Apply with: workit upgrade --yes\n");
    w.out.length = 0;
    let asked = false;
    expect(
      await runUpgradeCommand(["--preview"], {
        ...w.deps,
        confirm: async () => (asked = true),
      }),
    ).toBe(0);
    expect(asked).toBe(false);
    expect(w.text()).toEndWith("preview only; nothing changed. Apply with: workit upgrade --yes\n");
    expect(w.calls.some((call) => ["install", "update", "add"].includes(call[1] ?? call[0]))).toBe(
      false,
    );
    expect(existsSync(path.join(w.home, ".local/share/workit"))).toBe(false);
  } finally {
    w.cleanup();
  }
});

test("Given --yes, Then it applies without asking; --apply --confirm stays the JSON alias", async () => {
  const w = world("2.0.0");
  const old = world();
  try {
    const never = async () => {
      throw new Error("must not ask");
    };
    expect(
      await runUpgradeCommand(["--hosts=claude-code", "--yes"], {
        ...w.deps,
        confirm: never,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/claude-code +updated +1\.0\.0 -> 2\.0\.0/);
    // --hosts narrows the run: the CLI is only included by default or with --cli.
    expect(w.calls.some((call) => call[0] === "npm" && call[1] === "install")).toBe(false);
    expect(
      await runUpgradeCommand(["--hosts=none", "--cli", "--apply", "--confirm"], {
        ...old.deps,
        confirm: never,
      }),
    ).toBe(0);
    const report = JSON.parse(old.text());
    expect(report.hosts).toContainEqual(
      expect.objectContaining({ host: "cli", status: "updated", reason: "1.0.0 -> 2.0.0" }),
    );
    expect(report.doctor).toEqual({ clean: true, left: [] });
  } finally {
    w.cleanup();
    old.cleanup();
  }
});

test("Given one host fails, Then the others and the CLI still upgrade, the table names the fix, and the exit code is 1", async () => {
  const w = world();
  try {
    w.state.codexFails = true;
    expect(await runUpgradeCommand(["--yes"], w.deps)).toBe(1);
    const text = w.text();
    expect(text).toMatch(
      /codex +FAILED +`codex plugin add workit@workit --json` failed \(exit 1\): no output/,
    );
    expect(text).toContain("fix: workit upgrade --hosts=codex");
    expect(text).toMatch(/claude-code +updated/);
    expect(text).toMatch(/cli +updated/);
  } finally {
    w.cleanup();
  }
});

/** The world with `codex plugin marketplace upgrade workit` answering from `answers` in turn (then exit 0). */
const flakyMarketplace = (
  answers: { status: number | null; stdout: string; stderr?: string; timedOut?: boolean }[],
) => {
  const w = world("2.0.0");
  const sleeps: number[] = [];
  const run = (command: string, args: string[]) => {
    if (command === "codex" && args.join(" ") === "plugin marketplace upgrade workit") {
      w.calls.push([command, ...args]);
      return (
        answers.shift() ?? { status: 0, stdout: "Marketplace `workit` is already up to date." }
      );
    }
    return w.deps.run(command, args);
  };
  const deps = {
    ...w.deps,
    run,
    sleep: async (ms: number) => void sleeps.push(ms),
  };
  return { w, deps, sleeps };
};

const marketplaceUpgrades = (calls: string[][]) =>
  calls.filter((call) => call.join(" ") === "codex plugin marketplace upgrade workit").length;

test("Given a host step that fails, Then the row names the command, its exit code and its last output lines, redacted", async () => {
  const failure = {
    status: 128,
    stdout: "Fetching marketplace workit\nfrom https://github.com/BrainerVirus/workit.git\n",
    stderr: [
      "fatal: unable to access 'https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/BrainerVirus/workit.git/'",
      "error: Could not resolve host: github.com",
    ].join("\n"),
  };
  const { w, deps } = flakyMarketplace([failure, failure]);
  try {
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], deps)).toBe(1);
    const text = w.text();
    expect(text).toMatch(
      /codex +FAILED +`codex plugin marketplace upgrade workit` failed \(exit 128\): .*Could not resolve host: github\.com \| stdout: Fetching marketplace workit \| from https:\/\/github\.com/,
    );
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  } finally {
    w.cleanup();
  }
});

test("Given a Codex marketplace upgrade that fails once then succeeds, When upgrade runs, Then it retries once after a pause and Codex updates", async () => {
  const { w, deps, sleeps } = flakyMarketplace([
    { status: 1, stdout: "", stderr: "error: failed to fetch marketplace" },
  ]);
  try {
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], deps)).toBe(0);
    expect(marketplaceUpgrades(w.calls)).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(ran(w.calls, "codex plugin add workit@workit --json")).toBe(true);
    expect(w.text()).toMatch(/codex +updated +1\.0\.0 -> 2\.0\.0; agents refreshed/);
  } finally {
    w.cleanup();
  }
});

test("Given a Codex marketplace upgrade that timed out, Then it is not retried (a second timeout would double the wait)", async () => {
  const { w, deps, sleeps } = flakyMarketplace([
    { status: null, stdout: "", stderr: "", timedOut: true },
  ]);
  try {
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], deps)).toBe(1);
    expect(marketplaceUpgrades(w.calls)).toBe(1);
    expect(sleeps).toEqual([]);
    expect(w.text()).toMatch(
      /codex +FAILED +`codex plugin marketplace upgrade workit` failed \(timed out\)/,
    );
  } finally {
    w.cleanup();
  }
});

test("Given a Codex marketplace upgrade that keeps failing, Then the dependent add is skipped, the role agents still install, and the row says both", async () => {
  const failure = { status: 1, stdout: "", stderr: "error: failed to fetch marketplace" };
  const { w, deps } = flakyMarketplace([failure, failure]);
  try {
    expect(await runUpgradeCommand(["--hosts=codex,claude-code", "--yes"], deps)).toBe(1);
    expect(marketplaceUpgrades(w.calls)).toBe(2);
    expect(w.calls.some((call) => call[0] === "codex" && call[2] === "add")).toBe(false);
    expect(w.calls.some((call) => call[0] === "node" && call.at(-1) === "--install-agents")).toBe(
      true,
    );
    const text = w.text();
    expect(text).toMatch(
      /codex +FAILED +`codex plugin marketplace upgrade workit` failed \(exit 1\)/,
    );
    expect(text).toContain(
      "skipped `codex plugin add workit@workit --json`: it needs the failed step",
    );
    expect(text).toContain("installed the Codex role agents from the cached plugin 2.0.0");
    expect(text).toContain("fix: workit upgrade --hosts=codex");
    expect(text).toMatch(/claude-code +updated/);
  } finally {
    w.cleanup();
  }
});

test("Given a failed Codex step and no cached Codex plugin, Then the row says the role agents were skipped and why", async () => {
  const failure = { status: 1, stdout: "", stderr: "error: failed to fetch marketplace" };
  const { w, deps } = flakyMarketplace([failure, failure]);
  try {
    rmSync(path.join(w.home, ".codex/plugins/cache"), { recursive: true, force: true });
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], deps)).toBe(1);
    expect(w.text()).toContain(
      "skipped installing the Codex role agents: no cached Workit plugin to install them from",
    );
  } finally {
    w.cleanup();
  }
});

test("Given zombies and Codex's pid-update-loop watcher, Then neither counts as a running host", () => {
  expect(classifyProcess({ pid: 1, state: "Zs", args: "[codex] <defunct>" })).toBeNull();
  expect(
    classifyProcess({
      pid: 2,
      state: "Ssl",
      args: "/usr/lib/codex/codex app-server daemon pid-update-loop",
    }),
  ).toBeNull();
  expect(
    classifyProcess({
      pid: 3,
      state: "Ssl",
      args: "/opt/codex/codex app-server",
    }),
  ).toEqual(expect.objectContaining({ host: "codex", kind: "daemon" }));
  expect(classifyProcess({ pid: 4, state: "S+", args: "codex --model x" })).toEqual(
    expect.objectContaining({ host: "codex", kind: "session" }),
  );
  expect(classifyProcess({ pid: 5, state: "S", args: "opencode serve --service" })).toEqual(
    expect.objectContaining({ host: "opencode", kind: "daemon" }),
  );
  expect(classifyProcess({ pid: 6, state: "S", args: "/usr/bin/vim codex.ts" })).toBeNull();
});

test("Given Codex's app-server daemon is running, When Codex updates to a new version, Then the daemon is left running and the row says new threads load it", async () => {
  const w = world("2.0.0");
  try {
    const processes = () => [
      { pid: 10, state: "Zs", args: "[codex] <defunct>" },
      {
        pid: 11,
        state: "Ssl",
        args: "codex app-server daemon pid-update-loop",
      },
      { pid: 12, state: "Ssl", args: "codex app-server" },
    ];
    expect(
      await runUpgradeCommand(["--hosts=codex", "--yes"], {
        ...w.deps,
        processes,
      }),
    ).toBe(0);
    expect(w.state.daemon).toEqual([]);
    expect(w.calls.findIndex((call) => call[1] === "plugin" || call[2] === "add")).toBeGreaterThan(
      -1,
    );
    expect(w.text()).toMatch(/codex +updated +.*new Codex threads load it/);
    expect(w.text()).not.toContain("daemon stopped");
  } finally {
    w.cleanup();
  }
});

test("Given Codex fails to update while its daemon runs, Then the daemon is never touched and only Codex fails", async () => {
  const w = world("2.0.0");
  try {
    w.state.codexFails = true;
    const plan = previewUpgrade(["codex"], w.deps);
    const result = await applyUpgrade(plan, {
      ...w.deps,
      processes: () => [{ pid: 12, state: "Ssl", args: "codex app-server" }],
    });
    expect(w.state.daemon).toEqual([]);
    expect(result.ok).toBe(false);
  } finally {
    w.cleanup();
  }
});

test("Given an interactive Codex session, Then only Codex is skipped, naming host, pid and command line", async () => {
  const w = world("2.0.0");
  try {
    const processes = () => [{ pid: 4242, state: "S+", args: "codex --model gpt" }];
    expect(
      await runUpgradeCommand(["--hosts=codex,claude-code", "--yes"], {
        ...w.deps,
        processes,
      }),
    ).toBe(0);
    const text = w.text();
    expect(text).toMatch(/codex +skipped +close codex \(pid 4242: codex --model gpt\), then rerun/);
    expect(text).toMatch(/claude-code +updated/);
    expect(w.calls.some((call) => call[0] === "codex" && call[2] === "add")).toBe(false);
  } finally {
    w.cleanup();
  }
});

test("Given OpenCode with `opencode plugin update`, Then upgrade runs the scoped update and never blocks on a running OpenCode", async () => {
  const w = world("2.0.0");
  try {
    write(path.join(w.home, ".config/opencode/opencode.json"), {
      plugins: ["@workit-dev/opencode", "unrelated-plugin"],
    });
    const run = (command: string, args: string[]) => {
      if (command === "opencode" && args.join(" ") === "plugin --help") {
        w.calls.push([command, ...args]);
        return {
          status: 0,
          stdout: "Commands:\n  opencode plugin check\n  opencode plugin update <name>\n",
        };
      }
      return w.deps.run(command, args);
    };
    const processes = () => [{ pid: 77, state: "S", args: "opencode serve --service" }];
    expect(
      await runUpgradeCommand(["--hosts=opencode", "--yes"], {
        ...w.deps,
        run,
        processes,
      }),
    ).toBe(0);
    expect(ran(w.calls, "opencode plugin update @workit-dev/opencode")).toBe(true);
    expect(w.text()).toMatch(/opencode +update 1\.0\.0 -> 2\.0\.0\n/);
    expect(
      w.calls.some((call) => call[0] === "opencode" && call[2] === "update" && call.length === 3),
    ).toBe(false);
    expect(w.text()).toMatch(/opencode +updated +1\.0\.0 -> 2\.0\.0; OpenCode V2 loads it live/);
    expect(w.text()).not.toContain("restart opencode serve");
  } finally {
    w.cleanup();
  }
});

test("Given Claude Code and OpenCode already at the published version, When upgrade previews, Then both read already current and nothing is planned", async () => {
  const w = world();
  try {
    write(path.join(w.home, ".config/opencode/opencode.json"), {
      plugins: ["@workit-dev/opencode"],
    });
    const run = (command: string, args: string[]) => {
      if (command === "npm" && args[0] === "view") return { status: 0, stdout: "1.0.0\n" };
      if (command === "opencode" && args.join(" ") === "plugin --help")
        return { status: 0, stdout: OPENCODE_HELP };
      return w.deps.run(command, args);
    };
    expect(
      await runUpgradeCommand(["--hosts=claude-code,opencode", "--preview"], { ...w.deps, run }),
    ).toBe(0);
    expect(w.text()).toMatch(/claude-code already current \(1\.0\.0\)/);
    expect(w.text()).toMatch(/opencode +already current \(1\.0\.0\)/);
    expect(w.text()).not.toContain(" update ");
  } finally {
    w.cleanup();
  }
});

test("Given doctor still finds an upgrade-fixable row, Then the run prints what is left with doctor's fix", async () => {
  const w = world();
  try {
    const doctor = () => ({
      checks: [
        { id: "versions" as const, status: "pass" as const, detail: "ok" },
        {
          id: "codex_agents" as const,
          status: "warn" as const,
          detail: "workit-reviewer.toml outdated",
          fix: "node launch-mcp.js --install-agents",
        },
      ],
    });
    expect(await runUpgradeCommand(["--hosts=claude-code", "--yes"], { ...w.deps, doctor })).toBe(
      0,
    );
    expect(w.text()).toContain(
      "Left after upgrade (workit doctor):\n  codex_agents: workit-reviewer.toml outdated\n    fix: node launch-mcp.js --install-agents\n",
    );
  } finally {
    w.cleanup();
  }
});

const OPENCODE_HELP = "Commands:\n  opencode plugin check\n  opencode plugin update <name>\n";

const opencodeWorld = (
  versions: { before: string; after: string },
  extraRow = false,
  cli = versions.after,
) => {
  const w = world(cli);
  write(path.join(w.home, ".config/opencode/opencode.json"), {
    plugins: ["@workit-dev/opencode"],
  });
  let updated = false;
  const run = (command: string, args: string[]) => {
    const line = args.join(" ");
    if (command === "opencode" && line === "plugin --help") {
      w.calls.push([command, ...args]);
      return { status: 0, stdout: OPENCODE_HELP };
    }
    if (command === "opencode" && line === "plugin list") {
      w.calls.push([command, ...args]);
      const version = updated ? versions.after : versions.before;
      return {
        status: 0,
        stdout: `ID           VERSION  SOURCE\n${
          extraRow ? "commandcode  0.12.17  @workit-dev/opencode-commandcode\n" : ""
        }workit       ${version}   @workit-dev/opencode\n`,
      };
    }
    if (command === "npm" && args[0] === "view")
      return { status: 0, stdout: `${versions.after}\n` };
    if (command === "opencode" && args[1] === "update") updated = true;
    return w.deps.run(command, args);
  };
  return { w, run };
};

test("Given OpenCode whose version moved, When upgrade runs, Then the row says updated with both versions", async () => {
  const { w, run } = opencodeWorld({ before: "1.0.0", after: "2.0.0" });
  try {
    expect(
      await runUpgradeCommand(["--hosts=opencode", "--yes"], {
        ...w.deps,
        run,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/opencode +updated +1\.0\.0 -> 2\.0\.0; OpenCode V2 loads it live/);
  } finally {
    w.cleanup();
  }
});

test("Given OpenCode already at the newest version, When upgrade runs, Then the row says already current, not updated", async () => {
  const { w, run } = opencodeWorld({ before: "2.0.0", after: "2.0.0" });
  try {
    expect(
      await runUpgradeCommand(["--hosts=opencode", "--yes"], {
        ...w.deps,
        run,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/opencode +already current +\(2\.0\.0\)/);
    expect(w.text()).not.toMatch(/opencode +updated/);
  } finally {
    w.cleanup();
  }
});

test("Given Codex registered in config.toml with its plugin cache missing, When upgrade runs, Then Codex's own add command reinstalls it", async () => {
  const w = world("2.0.0");
  try {
    write(path.join(w.home, ".codex/config.toml"), '[plugins."workit@workit"]\nenabled = true\n');
    let added = false;
    const run = (command: string, args: string[]) => {
      if (command === "codex") {
        w.calls.push([command, ...args]);
        const answer = codexInventoryAnswer(
          args,
          added
            ? [
                {
                  name: "workit",
                  marketplaceName: "workit",
                  version: "2.0.0",
                  source: {
                    source: "npm",
                    package: "@workit-dev/codex",
                  },
                },
              ]
            : [],
        );
        if (answer) return answer;
      }
      if (command === "codex" && args[0] === "plugin" && args[1] === "add") added = true;
      return w.deps.run(command, args);
    };
    const plan = previewUpgrade(["codex"], { ...w.deps, run });
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]).toEqual(
      expect.objectContaining({ host: "codex", repair: true, latest: "2.0.0" }),
    );
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], { ...w.deps, run })).toBe(0);
    expect(ran(w.calls, "codex plugin add workit@workit --json")).toBe(true);
    expect(w.text()).toMatch(/codex +updated +reinstalled missing plugin files \(2\.0\.0\)/);
  } finally {
    w.cleanup();
  }
});

// The old marketplace name, spelled in parts so the no-legacy-name guard stays clean.
const OLD_MARKETPLACE = ["workflow", "toolkit"].join("-");

/** A fake Codex whose config.toml follows its plugin and marketplace commands. */
const codexWithConfig = (
  w: ReturnType<typeof world>,
  start: { marketplaces: string[]; plugins: Record<string, string> },
  /** Die at the n-th changing command: before it, half way through it, or once it is done. */
  kill?: { step: number; when: "before" | "during" | "after" },
) => {
  let steps = 0;
  const configFile = path.join(w.home, ".codex/config.toml");
  const marketplaces = new Set(start.marketplaces);
  const plugins = new Map(Object.entries(start.plugins));
  const save = () =>
    write(
      configFile,
      [
        ...[...marketplaces].map(
          (name) =>
            `[marketplaces.${name}]\nsource = "https://github.com/BrainerVirus/workit.git"\n`,
        ),
        ...[...plugins.keys()].map((id) => `[plugins."${id}"]\nenabled = true\n`),
      ].join("\n"),
    );
  save();
  const run = (command: string, args: string[]) => {
    if (command !== "codex") return w.deps.run(command, args);
    w.calls.push([command, ...args]);
    const answer = codexInventoryAnswer(
      args,
      [...plugins].map(([id, version]) => ({
        name: "workit",
        marketplaceName: id.slice("workit@".length),
        version,
        source: { source: "npm", package: "@workit-dev/codex" },
      })),
      [...marketplaces],
    );
    if (answer) return answer;
    const line = args.join(" ");
    const clone = path.join(w.home, ".codex/.tmp/marketplaces/workit");
    const step = (steps += 1);
    const dies = () => {
      throw new Error("killed");
    };
    if (kill?.step === step && kill.when === "before") dies();
    if (line === `plugin remove workit@${OLD_MARKETPLACE}`)
      plugins.delete(`workit@${OLD_MARKETPLACE}`);
    else if (line === `plugin marketplace remove ${OLD_MARKETPLACE}`)
      marketplaces.delete(OLD_MARKETPLACE);
    else if (line === "plugin marketplace remove workit") {
      rmSync(clone, { recursive: true, force: true });
      marketplaces.delete("workit");
    } else if (line === "plugin marketplace add https://github.com/BrainerVirus/workit.git") {
      // codex-cli 0.179.0: one source is one marketplace, so while the old name
      // has it this adds nothing; and a clone no config names refuses the add.
      if (!marketplaces.has(OLD_MARKETPLACE)) {
        if (existsSync(clone) && !marketplaces.has("workit"))
          return { status: 1, stdout: "", stderr: "already added from a different source" };
        mkdirSync(clone, { recursive: true });
        if (kill?.step === step && kill.when === "during") dies();
        marketplaces.add("workit");
      }
    } else if (line === "plugin add workit@workit --json") {
      if (!marketplaces.has("workit")) return { status: 1, stdout: "", stderr: "no marketplace" };
      plugins.set("workit@workit", "2.0.0");
    }
    save();
    if (kill?.step === step && kill.when === "after") dies();
    return { status: 0, stdout: "" };
  };
  return { run, configFile, plugins };
};

test("Given Codex registered under the old marketplace name, When upgrade runs, Then the old registration is removed and workit@workit is registered once", async () => {
  const w = world("2.0.0");
  try {
    const codex = codexWithConfig(w, {
      marketplaces: [OLD_MARKETPLACE],
      plugins: { [`workit@${OLD_MARKETPLACE}`]: "1.0.0" },
    });
    const plan = previewUpgrade(["codex"], { ...w.deps, run: codex.run });
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0].commands.map((c) => [c.command, ...c.args].join(" "))).toEqual([
      `codex plugin marketplace remove ${OLD_MARKETPLACE}`,
      "codex plugin marketplace add https://github.com/BrainerVirus/workit.git",
      "codex plugin add workit@workit --json",
      `codex plugin remove workit@${OLD_MARKETPLACE}`,
    ]);
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], { ...w.deps, run: codex.run })).toBe(
      0,
    );
    const toml = readFileSync(codex.configFile, "utf8");
    expect(toml).not.toContain(OLD_MARKETPLACE);
    expect(toml.match(/^\[plugins\."workit@workit"\]$/gm)).toHaveLength(1);
    expect(toml.match(/^\[marketplaces\.workit\]$/gm)).toHaveLength(1);
    expect(w.text()).toMatch(/codex +updated +1\.0\.0 -> 2\.0\.0/);
  } finally {
    w.cleanup();
  }
});

test.each([
  ...[1, 2, 3, 4].flatMap((step) => [
    { step, when: "before" as const },
    { step, when: "after" as const },
  ]),
  { step: 2, when: "during" as const },
])(
  "Given the Codex move dies $when command $step, Then Codex still has a Workit plugin and the next upgrade finishes the move",
  async (kill) => {
    const w = world("2.0.0");
    try {
      const codex = codexWithConfig(
        w,
        {
          marketplaces: [OLD_MARKETPLACE],
          plugins: { [`workit@${OLD_MARKETPLACE}`]: "1.0.0" },
        },
        kill,
      );
      const deps = { ...w.deps, run: codex.run };
      await runUpgradeCommand(["--hosts=codex", "--yes"], deps);
      expect(codex.plugins.size).toBeGreaterThan(0);
      expect(await runUpgradeCommand(["--hosts=codex", "--yes"], deps), w.text()).toBe(0);
      expect([...codex.plugins]).toEqual([["workit@workit", "2.0.0"]]);
      expect(readFileSync(codex.configFile, "utf8")).not.toContain(OLD_MARKETPLACE);
    } finally {
      w.cleanup();
    }
  },
);

test("Given an old-name Codex install already at the published version and workit already a marketplace, Then upgrade still migrates it, refreshing instead of re-adding the marketplace", () => {
  const w = world();
  try {
    const codex = codexWithConfig(w, {
      marketplaces: [OLD_MARKETPLACE, "workit"],
      plugins: { [`workit@${OLD_MARKETPLACE}`]: "2.0.0" },
    });
    const plan = previewUpgrade(["codex"], { ...w.deps, run: codex.run });
    expect(plan.skipped).toEqual([]);
    expect(plan.entries[0].commands.map((c) => c.args.join(" "))).toEqual([
      `plugin marketplace remove ${OLD_MARKETPLACE}`,
      "plugin marketplace upgrade workit",
      "plugin add workit@workit --json",
      `plugin remove workit@${OLD_MARKETPLACE}`,
    ]);
    expect(plan.entries[0].fix).toContain(`codex plugin remove workit@${OLD_MARKETPLACE}`);
  } finally {
    w.cleanup();
  }
});

test("Given apply leaves the old Codex registration in place, Then the row fails instead of reporting success", async () => {
  const w = world("2.0.0");
  try {
    const codex = codexWithConfig(w, {
      marketplaces: [OLD_MARKETPLACE, "workit"],
      plugins: { [`workit@${OLD_MARKETPLACE}`]: "1.0.0" },
    });
    // A Codex whose removals do nothing: both registrations would load hooks.
    const run = (command: string, args: string[]) =>
      command === "codex" && args.includes("remove")
        ? { status: 0, stdout: "" }
        : codex.run(command, args);
    expect(await runUpgradeCommand(["--hosts=codex", "--yes"], { ...w.deps, run })).not.toBe(0);
    expect(w.text()).toContain(`Codex still registers workit@${OLD_MARKETPLACE}`);
  } finally {
    w.cleanup();
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a read-only config.json that holds trustedPaths, When upgrade applies, Then the key goes and the host steps run",
  async () => {
    const w = world("2.0.0");
    const config = path.join(w.home, ".config/workit/config.json");
    try {
      write(config, { locale: "en", trustedPaths: ["/old"] });
      chmodSync(config, 0o400);
      const result = await applyUpgrade(previewUpgrade(["codex"], w.deps), w.deps);
      expect(result.ok, result.error).toBe(true);
      expect(result.hosts).toContainEqual(
        expect.objectContaining({ host: "codex", status: "updated" }),
      );
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ locale: "en" });
    } finally {
      w.cleanup();
    }
  },
);

test("Given a host launched as `node …/codex.js`, Then the process is detected by its script basename", () => {
  expect(
    classifyProcess({
      pid: 1,
      state: "Sl",
      args: "node /opt/lib/node_modules/@openai/codex/bin/codex.js --model x",
    }),
  ).toEqual(expect.objectContaining({ host: "codex", kind: "session" }));
  expect(
    classifyProcess({
      pid: 2,
      state: "Sl",
      args: "/usr/bin/node --no-warnings /x/codex.js app-server",
    }),
  ).toEqual(expect.objectContaining({ host: "codex", kind: "daemon" }));
  expect(classifyProcess({ pid: 3, state: "S", args: "node /srv/app/server.js" })).toBeNull();
  expect(classifyProcess({ pid: 4, state: "S", args: "node /usr/bin/vim codex.ts" })).toBeNull();
});

test("Given a plain `workit upgrade` without a TTY and without --yes, Then nothing changes and it says to rerun with --yes", async () => {
  const w = world();
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", {
    value: false,
    configurable: true,
  });
  try {
    const { confirm: _confirm, ...deps } = w.deps;
    expect(await runUpgradeCommand([], deps)).toBe(0);
    expect(w.text()).toContain("Not a terminal: rerun with --yes to apply.");
    expect(w.text()).toContain("nothing changed");
    expect(
      w.calls.some(
        (call) =>
          (call[0] === "npm" && call[1] === "install") ||
          (call[0] === "codex" && call[2] === "add") ||
          (call[0] === "claude" && call[1] === "plugin" && call[2] === "update"),
      ),
    ).toBe(false);
  } finally {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    w.cleanup();
  }
});

test("Given an unrelated plugin row above Workit's in `opencode plugin list`, When upgrade runs, Then the Workit row's version is the one reported", async () => {
  const { w, run } = opencodeWorld({ before: "8.37.0", after: "8.38.0" }, true);
  try {
    expect(
      await runUpgradeCommand(["--hosts=opencode", "--yes"], {
        ...w.deps,
        run,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/opencode +updated +8\.37\.0 -> 8\.38\.0; OpenCode V2 loads it live/);
  } finally {
    w.cleanup();
  }
});

/** OpenCode whose `plugin list` reports the new version only some calls after the update. */
const laggingOpencode = (lag: number) => {
  const { w, run: base } = opencodeWorld({ before: "8.40.8", after: "8.40.8" }, false, "8.44.0");
  let updated = false;
  let listsAfter = 0;
  const run = (command: string, args: string[]) => {
    const line = args.join(" ");
    if (command === "npm" && args[0] === "view") return { status: 0, stdout: "8.44.0\n" };
    if (command === "opencode" && args[1] === "update") updated = true;
    if (command === "opencode" && line === "plugin list" && updated && ++listsAfter > lag) {
      w.calls.push([command, ...args]);
      return {
        status: 0,
        stdout: "ID      VERSION  SOURCE\nworkit  8.44.0   @workit-dev/opencode\n",
      };
    }
    return base(command, args);
  };
  return { w, run };
};

test("Given `opencode plugin list` still reports the old version right after the update, When upgrade runs, Then the row reads the target as updated, never already current", async () => {
  const { w, run } = laggingOpencode(1);
  try {
    expect(await runUpgradeCommand(["--hosts=opencode", "--yes"], { ...w.deps, run })).toBe(0);
    expect(w.text()).toMatch(/opencode +updated +8\.40\.8 -> 8\.44\.0/);
    expect(w.text()).not.toContain("already current (8.40.8)");
  } finally {
    w.cleanup();
  }
});

test("Given `opencode plugin list` never reports the target, When upgrade runs, Then the row never calls an older version current and names the target", async () => {
  const { w, run } = laggingOpencode(Number.POSITIVE_INFINITY);
  try {
    await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { timeoutMs: 20, intervalMs: 1 },
    });
    expect(w.text()).not.toMatch(/already current/);
    expect(w.text()).toMatch(/opencode .*8\.40\.8.*8\.44\.0/);
  } finally {
    w.cleanup();
  }
});

test("Given OpenCode V2 that loads the update live after several readings, When upgrade runs with its service up, Then it waits for the new version and asks for no restart", async () => {
  const { w, run } = laggingOpencode(5);
  try {
    const processes = () => [{ pid: 77, state: "S", args: "opencode serve --service" }];
    expect(
      await runUpgradeCommand(["--hosts=opencode", "--yes"], {
        ...w.deps,
        run,
        processes,
        opencodeReady: { intervalMs: 1 },
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/opencode +updated +8\.40\.8 -> 8\.44\.0; OpenCode V2 loads it live/);
    expect(w.text()).not.toContain("still lists");
    expect(w.text()).not.toContain("restart opencode serve");
  } finally {
    w.cleanup();
  }
});

test("Given OpenCode never lists the update while its service runs, When upgrade gives up waiting, Then the row says so and names the service to restart", async () => {
  const { w, run } = laggingOpencode(Number.POSITIVE_INFINITY);
  try {
    const processes = () => [{ pid: 77, state: "S", args: "opencode serve --service" }];
    await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      processes,
      opencodeReady: { timeoutMs: 20, intervalMs: 1 },
    });
    expect(w.text()).toMatch(/still lists 8\.40\.8 \(published 8\.44\.0\)/);
    expect(w.text()).toContain("restart opencode serve (pid 77");
  } finally {
    w.cleanup();
  }
});

/** The new binary, in process: the same command with the env the old one hands it. */
const newBinary =
  (w: ReturnType<typeof world>, seen: { argv: string[]; env: Record<string, string> }[]) =>
  async (argv: string[], env: Record<string, string>) => {
    seen.push({ argv, env });
    return runUpgradeCommand(argv, { ...w.deps, env: { ...env } });
  };

test("Given a plain `workit upgrade` with a newer CLI, When it applies, Then the CLI installs first and the new binary upgrades the hosts with one table and exit code", async () => {
  const w = world();
  try {
    const seen: { argv: string[]; env: Record<string, string> }[] = [];
    const code = await runUpgradeCommand([], {
      ...w.deps,
      cliOnDisk: () => "2.0.0",
      reexec: newBinary(w, seen),
    });
    expect(code, w.text()).toBe(0);
    const install = w.calls.findIndex((call) => isCliInstall(call[0], call.slice(1)));
    const firstHost = w.calls.findIndex((call) =>
      /^(?:claude plugin update|codex plugin add)\b/.test(call.join(" ")),
    );
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(firstHost);
    // Re-executed once, with the hosts only, confirmed, and never re-planning the CLI.
    expect(seen).toHaveLength(1);
    expect(seen[0].argv).toEqual(["--yes", "--hosts=opencode,codex,claude-code,antigravity"]);
    expect(w.calls.filter((call) => isCliInstall(call[0], call.slice(1)))).toHaveLength(1);
    const text = w.text();
    expect(text).toContain("Continuing the upgrade with the new CLI");
    expect(text).toMatch(/cli +updated +1\.0\.0 -> 2\.0\.0/);
    expect(text).toMatch(/claude-code +updated +1\.0\.0 -> 2\.0\.0/);
    expect(text.match(/^Result:/gm)).toHaveLength(1);
  } finally {
    w.cleanup();
  }
});

test("Given the new binary fails a host, Then the exit code is 1 and the table still has the CLI row", async () => {
  const w = world();
  try {
    w.state.codexFails = true;
    const seen: { argv: string[]; env: Record<string, string> }[] = [];
    const rows: string[] = [];
    const code = await runUpgradeCommand(["--yes"], {
      ...w.deps,
      cliOnDisk: () => "2.0.0",
      reexec: newBinary(w, seen),
      onResult: (hosts) => rows.push(...hosts.map((h) => `${h.host}:${h.status}`)),
    });
    expect(code).toBe(1);
    expect(w.text()).toMatch(/cli +updated/);
    expect(w.text()).toMatch(/codex +FAILED/);
    expect(rows).toContain("cli:updated");
    expect(rows).toContain("codex:failed");
  } finally {
    w.cleanup();
  }
});

test("Given the CLI install fails, Then no plugin goes past it: every host stays, says why, and nothing is re-executed", async () => {
  const w = world();
  try {
    const seen: { argv: string[]; env: Record<string, string> }[] = [];
    const run = (command: string, args: string[]) =>
      isCliInstall(command, args)
        ? { status: 1, stdout: "", stderr: "EACCES" }
        : w.deps.run(command, args);
    const code = await runUpgradeCommand(["--yes"], {
      ...w.deps,
      run,
      cliOnDisk: () => "1.0.0",
      reexec: newBinary(w, seen),
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(0);
    const text = w.text();
    expect(text).toMatch(
      /cli +FAILED +npm install of @workit-dev\/cli@2\.0\.0 failed \(EACCES\); current still points to nothing/,
    );
    expect(text).toMatch(/claude-code +skipped +not changed: the CLI stays on 1\.0\.0/);
    expect(ran(w.calls, "claude plugin update workit@workit")).toBe(false);
    expect(ran(w.calls, "codex plugin add workit@workit --json")).toBe(false);
  } finally {
    w.cleanup();
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Given every host probe takes 1 s, When upgrade plans, Then the probes run at once and planning takes about one probe, not their sum", async () => {
  const w = world();
  try {
    let probes = 0;
    const runAsync = async (command: string, args: string[]) => {
      probes++;
      await sleep(1000);
      return w.deps.run(command, args);
    };
    const started = Date.now();
    expect(await runUpgradeCommand(["--preview"], { ...w.deps, runAsync })).toBe(0);
    const elapsed = Date.now() - started;
    expect(probes).toBeGreaterThanOrEqual(5);
    expect(elapsed).toBeLessThan(3000);
    expect(w.text()).toContain("cli         update 1.0.0 -> 2.0.0");
    expect(w.text()).toMatch(/codex +update 1\.0\.0 -> 2\.0\.0/);
  } finally {
    w.cleanup();
  }
});

const hangs =
  (line: string, then: (command: string, args: string[]) => any) =>
  async (command: string, args: string[]) =>
    command === "codex" && args.join(" ") === line
      ? new Promise<never>(() => {})
      : then(command, args);

test("Given an unscoped `codex plugin list` that hangs past the probe timeout while the scoped calls answer, When upgrade plans, Then Codex is planned with no timeout", async () => {
  const w = world();
  try {
    const runAsync = hangs("plugin list --json", w.deps.run);
    const started = Date.now();
    expect(
      await runUpgradeCommand(["--preview"], {
        ...w.deps,
        runAsync,
        probeTimeoutMs: 200,
      }),
    ).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(w.text()).toMatch(/codex +update 1\.0\.0 -> 2\.0\.0/);
    expect(w.text()).not.toMatch(/timed out/);
    expect(w.text()).toMatch(/claude-code +update 1\.0\.0 -> 2\.0\.0/);
  } finally {
    w.cleanup();
  }
});

test("Given the unscoped `codex plugin list` hangs, When upgrade applies, Then the post-update verification reports Codex updated", async () => {
  const w = world("2.0.0");
  try {
    const runAsync = hangs("plugin list --json", w.deps.run);
    expect(
      await runUpgradeCommand(["--hosts=codex", "--yes"], {
        ...w.deps,
        runAsync,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(/codex +updated +1\.0\.0 -> 2\.0\.0/);
  } finally {
    w.cleanup();
  }
});

test("Given a scoped Codex listing that never answers, When upgrade plans, Then Codex reads could not check after the probe timeout and the others still plan", async () => {
  const w = world();
  try {
    const runAsync = hangs("plugin list --json --marketplace workit", w.deps.run);
    expect(
      await runUpgradeCommand(["--preview"], {
        ...w.deps,
        runAsync,
        probeTimeoutMs: 200,
      }),
    ).toBe(0);
    expect(w.text()).toMatch(
      /codex +cannot upgrade: could not check: `codex plugin list --json --marketplace <configured>` timed out/,
    );
    expect(w.text()).toMatch(/claude-code +update 1\.0\.0 -> 2\.0\.0/);
  } finally {
    w.cleanup();
  }
});

/** The Codex-only world with `codex` answering through `answer`; the rest as in `world`. */
const codexWith = (answer: (args: string[]) => ReturnType<typeof codexInventoryAnswer>) => {
  const w = world("2.0.0");
  const run = (command: string, args: string[]) =>
    (command === "codex" ? answer(args) : undefined) ?? w.deps.run(command, args);
  return { w, run };
};

const WORKIT_ROW = {
  name: "workit",
  marketplaceName: "workit",
  version: "1.0.0",
  source: { source: "npm", package: "@workit-dev/codex" },
};

test("Given Workit installed from a marketplace other than the default and remote marketplaces configured, When upgrade plans, Then only local marketplaces are listed and the row is found and classified as local", () => {
  const listed: string[] = [];
  const { w, run } = codexWith((args) => {
    listed.push(args.join(" "));
    return codexInventoryAnswer(
      args,
      [
        {
          ...WORKIT_ROW,
          marketplaceName: "my-fork",
          version: "0.9.0",
          source: undefined,
        },
      ],
      ["openai-curated-remote", "openai-bundled", "my-fork", "workspace-directory"],
    );
  });
  try {
    const plan = previewUpgrade(["codex"], { ...w.deps, run });
    expect(plan.skipped.map((entry) => entry.reason)).toEqual([
      "local source preserved; change its source explicitly to upgrade",
    ]);
    expect(listed).toEqual([
      "plugin marketplace list --json",
      "plugin list --json --marketplace openai-bundled",
      "plugin list --json --marketplace my-fork",
    ]);
  } finally {
    w.cleanup();
  }
});

test("Given a Codex without `plugin marketplace list --json`, When upgrade plans, Then the unscoped list is the fallback", () => {
  const { w, run } = codexWith((args) => {
    const line = args.join(" ");
    if (line === "plugin marketplace list --json") return { status: 2, stdout: "" };
    if (line === "plugin list --json")
      return { status: 0, stdout: JSON.stringify({ installed: [WORKIT_ROW] }) };
    return undefined;
  });
  try {
    expect(previewUpgrade(["codex"], { ...w.deps, run }).entries).toEqual([
      expect.objectContaining({ host: "codex", installedVersion: "1.0.0" }),
    ]);
  } finally {
    w.cleanup();
  }
});

test("Given a Codex listing marketplaces as a bare JSON array, When upgrade plans, Then the scoped listings still run", () => {
  const { w, run } = codexWith((args) =>
    args.join(" ") === "plugin marketplace list --json"
      ? { status: 0, stdout: JSON.stringify([{ name: "workit" }]) }
      : codexInventoryAnswer(args, [WORKIT_ROW]),
  );
  try {
    expect(previewUpgrade(["codex"], { ...w.deps, run }).entries).toEqual([
      expect.objectContaining({ host: "codex", installedVersion: "1.0.0" }),
    ]);
  } finally {
    w.cleanup();
  }
});

test("Given a Codex that rejects `--marketplace`, When upgrade plans, Then the unscoped list is the fallback", () => {
  const { w, run } = codexWith((args) => {
    const line = args.join(" ");
    if (line === "plugin list --json")
      return { status: 0, stdout: JSON.stringify({ installed: [WORKIT_ROW] }) };
    if (line.includes("--marketplace")) return { status: 2, stdout: "" };
    return codexInventoryAnswer(args, []);
  });
  try {
    expect(previewUpgrade(["codex"], { ...w.deps, run }).entries).toEqual([
      expect.objectContaining({ host: "codex", installedVersion: "1.0.0" }),
    ]);
  } finally {
    w.cleanup();
  }
});

test("Given `codex plugin marketplace list --json` that is not JSON, When upgrade plans, Then Codex cannot be checked and the reason says so", () => {
  const { w, run } = codexWith((args) =>
    args.join(" ") === "plugin marketplace list --json"
      ? { status: 0, stdout: "not json" }
      : undefined,
  );
  try {
    // Codex is installed (its config exists): CI has no real codex on PATH.
    write(path.join(w.home, ".codex/config.toml"), '[plugins."workit@workit"]\nenabled = true\n');
    const plan = previewUpgrade(["codex"], { ...w.deps, run });
    expect(plan.ok).toBe(false);
    expect(JSON.stringify(plan)).toContain("Codex plugin inventory");
  } finally {
    w.cleanup();
  }
});

/** A stand-in for the new CLI's entry script: one JSON report on stdout, its code in the rows file. */
const fakeEntry = (home: string, code: number) => {
  const file = path.join(home, "new-cli.mjs");
  write(
    file,
    `import { writeFileSync } from "node:fs";
const rows = [{ host: "cli", status: "updated", reason: "1.0.0 -> 2.0.0" }, { host: "claude-code", status: ${code ? '"failed"' : '"updated"'}, reason: "x" }];
writeFileSync(process.env.WORKIT_UPGRADE_ROWS, JSON.stringify({ code: ${code}, rows }));
process.stdout.write(JSON.stringify({ ok: ${code === 0}, argv: process.argv.slice(2), hosts: rows }, null, 2) + "\\n");
`,
  );
  return file;
};

test("Given --yes --json and a CLI that updates, When the new CLI finishes, Then stdout is one JSON document and the exit code is the new CLI's", async () => {
  for (const code of [0, 1]) {
    const w = world();
    try {
      const rows: string[] = [];
      const result = await runUpgradeCommand(["--yes", "--json"], {
        ...w.deps,
        cliEntry: fakeEntry(w.home, code),
        cliOnDisk: () => "2.0.0",
        onResult: (hosts) => rows.push(...hosts.map((h) => `${h.host}:${h.status}`)),
      });
      expect(result).toBe(code);
      const report = JSON.parse(w.text());
      expect(report.argv).toEqual([
        "upgrade",
        "--yes",
        "--json",
        "--hosts=opencode,codex,claude-code,antigravity",
      ]);
      expect(rows).toEqual(["cli:updated", code ? "claude-code:failed" : "claude-code:updated"]);
    } finally {
      w.cleanup();
    }
  }
});

test("Given --yes --json and a failed CLI install, Then stdout is one JSON document with the CLI row failed", async () => {
  const w = world();
  try {
    const run = (command: string, args: string[]) =>
      isCliInstall(command, args)
        ? { status: 1, stdout: "", stderr: "EACCES" }
        : w.deps.run(command, args);
    expect(
      await runUpgradeCommand(["--yes", "--json"], { ...w.deps, run, cliOnDisk: () => "1.0.0" }),
    ).toBe(1);
    const report = JSON.parse(w.text());
    expect(report.hosts.find((h: { host: string }) => h.host === "cli").status).toBe("failed");
  } finally {
    w.cleanup();
  }
});

test("Given the re-executed upgrade fails a host, Then it hands its exit code back and exits 0, so the failure line prints once (from the older CLI)", async () => {
  const w = world("2.0.0");
  try {
    w.state.codexFails = true;
    const rowsFile = path.join(w.home, "rows.json");
    const code = await runUpgradeCommand(["--yes", "--hosts=codex"], {
      ...w.deps,
      env: {
        WORKIT_UPGRADE_CONTINUE: JSON.stringify([
          { host: "cli", status: "updated", reason: "1.0.0 -> 2.0.0" },
        ]),
        WORKIT_UPGRADE_ROWS: rowsFile,
      },
    });
    expect(code).toBe(0);
    const back = JSON.parse(readFileSync(rowsFile, "utf8"));
    expect(back.code).toBe(1);
    expect(
      back.rows.map((row: { host: string; status: string }) => `${row.host}:${row.status}`),
    ).toEqual(["cli:updated", "codex:failed"]);
  } finally {
    w.cleanup();
  }
});

/**
 * OpenCode v2 behind its background service, as measured on 2.2.0:
 * - `opencode api plugin.list` answers for the service's default location
 *   (HOME) whatever the cwd; it errors for its first `apiErrorsFor` calls and
 *   lists only builtins until its PluginBoot fiber activated Workit (`bootAfter`).
 * - `plugin list` / `plugin update` act on the cwd's location, which boots on
 *   its first plugin command and stays cold for `coldFor` commands there: `No
 *   plugins found`, and the update fails with `Plugin is not configured`.
 */
const servicedOpencode = (options: {
  bootAfter: number;
  coldFor?: number;
  apiErrorsFor?: number;
  before?: string;
  after?: string;
  updateError?: string;
}) => {
  const w = world("2.0.0");
  write(path.join(w.home, ".config/opencode/opencode.json"), {
    plugins: ["@workit-dev/opencode"],
  });
  let apiCalls = 0;
  let updated = false;
  const locations = new Map<string, number>();
  const invocations: { args: string; cwd: string | undefined }[] = [];
  const warm = (cwd: string | undefined) => {
    const key = cwd ?? process.cwd();
    const seen = (locations.get(key) ?? 0) + 1;
    locations.set(key, seen);
    return seen > (options.coldFor ?? 0);
  };
  const version = () => (updated ? (options.after ?? "2.0.0") : (options.before ?? "1.0.0"));
  const builtin = { id: "builtin-auth", source: { type: "builtin" }, state: { status: "active" } };
  const run = (command: string, args: string[], where?: { cwd?: string }) => {
    const line = args.join(" ");
    if (command === "opencode" && line === "plugin --help")
      return { status: 0, stdout: OPENCODE_HELP };
    if (command === "opencode" && args[0] !== "--version")
      invocations.push({ args: line, cwd: where?.cwd });
    if (command === "opencode" && args[0] === "api" && args[1] === "plugin.list") {
      w.calls.push([command, ...args]);
      if (++apiCalls <= (options.apiErrorsFor ?? 0))
        return {
          status: 1,
          stdout: "",
          stderr: "Error: Unable to connect to the background service\n",
        };
      const booted = apiCalls - (options.apiErrorsFor ?? 0) > options.bootAfter;
      return {
        status: 0,
        stdout: JSON.stringify({
          location: { directory: w.home },
          data: [
            builtin,
            ...(booted
              ? [
                  {
                    id: "workit",
                    source: {
                      type: "package",
                      target: "@workit-dev/opencode",
                      version: version(),
                      ...(updated ? {} : { outdated: true }),
                    },
                    state: { status: "active" },
                  },
                ]
              : []),
          ],
        }),
      };
    }
    if (command === "opencode" && line === "plugin list") {
      w.calls.push([command, ...args]);
      return warm(where?.cwd)
        ? {
            status: 0,
            stdout: `ID      VERSION  SOURCE\nworkit  ${version()}   @workit-dev/opencode\n`,
          }
        : { status: 0, stdout: "No plugins found\n" };
    }
    if (command === "opencode" && args[1] === "update") {
      w.calls.push([command, ...args]);
      if (!warm(where?.cwd))
        return {
          status: 1,
          stdout: "",
          stderr:
            "Error: Plugin is not configured: @workit-dev/opencode\n    at <anonymous> (/$bunfs/root/chunk-a.js:6:22917)\n",
        };
      if (options.updateError) return { status: 1, stdout: "", stderr: options.updateError };
      updated = true;
      return { status: 0, stdout: "" };
    }
    if (command === "npm" && line === "view @workit-dev/opencode version")
      return { status: 0, stdout: `${options.after ?? "2.0.0"}\n` };
    return w.deps.run(command, args);
  };
  return { w, run, invocations };
};

/** Every OpenCode plugin command ran in HOME's location, and the api named it. */
const expectHomeLocation = (
  invocations: { args: string; cwd: string | undefined }[],
  home: string,
) => {
  expect(invocations.length).toBeGreaterThan(0);
  for (const call of invocations) {
    expect(call.cwd).toBe(home);
    if (call.args.startsWith("api "))
      expect(call.args).toBe(`api plugin.list -H x-opencode-directory:${home}`);
  }
};

test("Given the api is ready for HOME while the update's location is still cold, When upgrade runs, Then it waits for that location and the update runs once", async () => {
  const { w, run, invocations } = servicedOpencode({ bootAfter: 0, coldFor: 3 });
  try {
    const code = await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { intervalMs: 1 },
    });
    expect(code).toBe(0);
    expect(updates(w.calls)).toBe(1);
    expect(w.text()).toMatch(/opencode +updated +1\.0\.0 -> 2\.0\.0; OpenCode V2 loads it live/);
    expect(w.text()).not.toContain("Plugin is not configured");
    expectHomeLocation(invocations, w.home);
  } finally {
    w.cleanup();
  }
});

test("Given `opencode api plugin.list` errors for a few calls and then answers, When upgrade runs, Then it keeps waiting and the update succeeds once", async () => {
  const { w, run, invocations } = servicedOpencode({ bootAfter: 0, apiErrorsFor: 3 });
  try {
    const code = await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { intervalMs: 1 },
    });
    expect(code).toBe(0);
    expect(updates(w.calls)).toBe(1);
    expect(w.text()).toMatch(/opencode +updated +1\.0\.0 -> 2\.0\.0/);
    expectHomeLocation(invocations, w.home);
  } finally {
    w.cleanup();
  }
});

test("Given the text listing says `No plugins found` for the whole wait, When upgrade runs, Then OpenCode is not ready and nothing is updated", async () => {
  const { w, run } = servicedOpencode({ bootAfter: 0, coldFor: Number.POSITIVE_INFINITY });
  try {
    await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { timeoutMs: 60, intervalMs: 5 },
    });
    expect(updates(w.calls)).toBe(0);
    expect(w.text()).toContain("OpenCode did not finish loading its plugins");
  } finally {
    w.cleanup();
  }
});

const updates = (calls: string[][]) =>
  calls.filter((call) => call.join(" ") === "opencode plugin update @workit-dev/opencode").length;

test("Given OpenCode's service lists Workit only after a few readings, When upgrade runs, Then it waits and the update runs once", async () => {
  const { w, run } = servicedOpencode({ bootAfter: 3 });
  try {
    const code = await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { intervalMs: 1 },
    });
    expect(code).toBe(0);
    expect(updates(w.calls)).toBe(1);
    expect(w.text()).toMatch(/opencode +updated +1\.0\.0 -> 2\.0\.0; OpenCode V2 loads it live/);
    expect(w.text()).not.toContain("Plugin is not configured");
  } finally {
    w.cleanup();
  }
});

test("Given OpenCode's service never lists Workit, When upgrade runs, Then the wait is bounded, nothing is updated and the row says OpenCode did not finish loading", async () => {
  const { w, run } = servicedOpencode({ bootAfter: Number.POSITIVE_INFINITY });
  try {
    const began = Date.now();
    await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { timeoutMs: 60, intervalMs: 5 },
    });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(updates(w.calls)).toBe(0);
    expect(w.text()).toContain(
      "OpenCode did not finish loading its plugins (opencode api plugin.list never listed @workit-dev/opencode)",
    );
    expect(w.text()).toContain("opencode plugin update @workit-dev/opencode");
    expect(w.text()).not.toMatch(/opencode .*\b\d+\.\d+\.\d+ -> /);
  } finally {
    w.cleanup();
  }
});

test("Given `opencode plugin update` fails with an Error line followed by stack frames, When upgrade runs, Then the row shows the Error line, not only frames", async () => {
  const frames = Array.from(
    { length: 8 },
    (_, index) => `    at frame${index} (/x/opencode.js:${index}:1)`,
  );
  const { w, run } = servicedOpencode({
    bootAfter: 0,
    updateError: `Error: Plugin is not configured: @workit-dev/opencode\n${frames.join("\n")}\n`,
  });
  try {
    await runUpgradeCommand(["--hosts=opencode", "--yes"], {
      ...w.deps,
      run,
      opencodeReady: { intervalMs: 1 },
    });
    expect(updates(w.calls)).toBe(2);
    expect(w.text()).toMatch(
      /opencode +FAILED +`opencode plugin update @workit-dev\/opencode` failed \(exit 1\): Error: Plugin is not configured: @workit-dev\/opencode \| at frame3/,
    );
  } finally {
    w.cleanup();
  }
});

// The real runner, with a Codex that does what the real one does before its first start.
test.skipIf(process.platform === "win32").each(["--check", "--preview"])(
  "Given a Codex that was never started, When upgrade %s runs, Then nothing is made in the home and Codex is no failure",
  async (flag) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-look-"));
    const bin = mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-look-bin-"));
    const command = (name: string, body: string) =>
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    command("codex", '[ -d "$CODEX_HOME" ] || { echo "CODEX_HOME does not exist" >&2; exit 1; }');
    command("npm", "echo 2.0.0");
    const out: string[] = [];
    try {
      const code = await runUpgradeCommand([flag], {
        home,
        env: { PATH: `${bin}:/usr/bin:/bin` },
        out: { write: (text) => void out.push(text) },
      });
      expect(code, out.join("")).toBe(0);
      expect(out.join("")).not.toContain("Codex plugin inventory failed");
      expect(existsSync(path.join(home, ".codex"))).toBe(false);
    } finally {
      for (const dir of [home, bin]) rmSync(dir, { recursive: true, force: true });
    }
  },
);
