// Gaps from a real `workit upgrade` (8.40.8): failed host commands keep their stderr, OpenCode's update is retried,
// the table has no repeated status words, doctor names the installed fix and
// Codex processes older than the plugin are reported. Temp HOME, injected deps.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { createProgress } from "@/packages/workit-cli/src/progress";
import { applyUpgrade, previewUpgrade } from "@/packages/workit-cli/src/upgrade";
import { table } from "@/packages/workit-cli/src/upgrade/report";
import {
  asyncRunner,
  failureReason,
  runner,
  stderrTail,
  type CommandResult,
} from "@/packages/workit-cli/src/upgrade/shared";

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const tempHome = () => mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-real-run-"));

const opencodeHome = () => {
  const home = tempHome();
  write(path.join(home, ".config/workit/config.json"), { locale: "en" });
  write(path.join(home, ".config/opencode/opencode.json"), {
    plugins: ["@workit-dev/opencode"],
  });
  const calls: string[] = [];
  let version = "1.0.0";
  const run = (command: string, args: string[]): CommandResult => {
    if (command === "opencode" && args.join(" ") === "plugin --help")
      return { status: 0, stdout: "Commands:\n  opencode plugin update <name>\n" };
    // An older OpenCode 2.x: no `api` operation, its text listing names Workit.
    if (command === "opencode" && args[0] === "api")
      return { status: 1, stdout: "", stderr: 'Error: unknown command "api"\n' };
    if (command === "opencode" && args[1] === "update") version = "2.0.0";
    if (command === "opencode" && args.join(" ") === "plugin list")
      return {
        status: 0,
        stdout: `ID      VERSION  SOURCE\nworkit  ${version}    @workit-dev/opencode\n`,
      };
    return { status: 0, stdout: "" };
  };
  return { home, calls, run };
};

test("Given `opencode plugin update` fails once and then succeeds, Then it is retried and the row is updated", async () => {
  const { home, calls, run } = opencodeHome();
  try {
    const plan = previewUpgrade(["opencode"], { home, run, processes: () => [] });
    let updates = 0;
    const result = await applyUpgrade(plan, {
      home,
      processes: () => [],
      run,
      runAsync: async (command, args) => {
        calls.push(`${command} ${args.join(" ")}`);
        if (args[1] === "update" && ++updates === 1)
          return { status: 1, stdout: "", stderr: "registry timeout" };
        return run(command, args);
      },
    });
    expect(updates).toBe(2);
    expect(result.ok).toBe(true);
    expect(result.hosts.find((entry) => entry.host === "opencode")?.status).toBe("updated");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Given `opencode plugin update` fails twice, Then the row is FAILED with the stderr tail in the reason", async () => {
  const { home, run } = opencodeHome();
  try {
    const plan = previewUpgrade(["opencode"], { home, run, processes: () => [] });
    let updates = 0;
    const result = await applyUpgrade(plan, {
      home,
      processes: () => [],
      run,
      runAsync: async (command, args) => {
        if (args[1] === "update") {
          updates++;
          return { status: 1, stdout: "", stderr: "first\nEAI_AGAIN registry.npmjs.org\n" };
        }
        return run(command, args);
      },
    });
    expect(updates).toBe(2);
    const row = result.hosts.find((entry) => entry.host === "opencode");
    expect(row?.status).toBe("failed");
    expect(row?.reason).toContain("EAI_AGAIN registry.npmjs.org");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stderrTail keeps the last five non-empty lines", () => {
  expect(stderrTail("a\nb\n\nc\nd\ne\nf\n")).toBe("b | c | d | e | f");
  expect(stderrTail(undefined)).toBe("");
});

test("Given a command that fails with its reason on stdout and nothing on stderr, Then the reason shows that stdout tail", () => {
  const command = { command: "claude", args: ["plugin", "update", "workit@workit"] };
  expect(
    failureReason(command, {
      status: 1,
      stdout:
        "Updating plugin...\n✘ Failed to update plugin workit@workit: version 8.45.2 not found\n",
      stderr: "",
    }),
  ).toBe(
    "`claude plugin update workit@workit` failed (exit 1): stdout: Updating plugin... | ✘ Failed to update plugin workit@workit: version 8.45.2 not found",
  );
  expect(failureReason(command, { status: 1, stdout: "", stderr: "boom" })).toBe(
    "`claude plugin update workit@workit` failed (exit 1): boom",
  );
});

test("Given a command that fails with output on both streams, timed out or silent, Then the reason says how it ended and keeps both tails", () => {
  const command = { command: "codex", args: ["plugin", "marketplace", "upgrade", "workit"] };
  expect(
    failureReason(command, {
      status: 2,
      stdout: "one\ntwo\nthree\nfour\n",
      stderr: "warning: slow\nfatal: remote hung up\n",
    }),
  ).toBe(
    "`codex plugin marketplace upgrade workit` failed (exit 2): warning: slow | fatal: remote hung up | stdout: two | three | four",
  );
  expect(failureReason(command, { status: 1, stdout: "", timedOut: true })).toBe(
    "`codex plugin marketplace upgrade workit` failed (timed out): no output",
  );
  expect(failureReason(command, { status: null, stdout: "" })).toBe(
    "`codex plugin marketplace upgrade workit` failed (exit unknown): no output",
  );
});

test("Given a current row and a permissions row, Then the table never repeats the status and the permissions row is not a host row", () => {
  const text = table([
    { host: "opencode", status: "current", reason: "already current (2.0.0)" },
    { host: "permissions", status: "updated", reason: "codex block refreshed in /x" },
  ]);
  expect(text).not.toContain("already current already current");
  expect(text).toMatch(/opencode +already current +\(2\.0\.0\)/);
  expect(text).toMatch(/permissions +updated +codex block refreshed/);
  expect(text.match(/codex/g)).toHaveLength(1);
});

const INSTALLED = Date.parse("2026-10-23T12:29:17.304Z");
const codexDoctor = (
  name: string,
  processes: { pid: number; startedMs: number; args: string }[] | null,
  installed = true,
) => {
  const home = path.join(tempHome(), name);
  const cwd = path.join(home, "cwd");
  mkdirSync(cwd, { recursive: true });
  if (installed) {
    write(path.join(home, ".codex/config.toml"), '[plugins."workit@workit"]\nenabled = true\n');
    const root = path.join(home, ".codex/plugins/cache/workit/workit/8.40.8");
    mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
    utimesSync(root, INSTALLED / 1000, INSTALLED / 1000);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
  };
  delete env.WORKIT_DEV;
  const report = runDoctor({
    host: "cli",
    home,
    cwd,
    workspaceRoot: cwd,
    configDir: path.join(home, ".config/workit"),
    stateDir: path.join(home, ".local/state/workit"),
    env,
    codexProcesses: () => processes,
  });
  rmSync(path.dirname(home), { recursive: true, force: true });
  return report.checks.find((check) => check.id === "codex_session_plugin")!;
};

test.skipIf(process.platform === "win32")(
  "Given Codex sessions older and newer than the plugin install, Then doctor warns for the older ones and says new sessions load it",
  () => {
    const row = codexDoctor("stale", [
      { pid: 4242, startedMs: INSTALLED - 3_600_000, args: "codex" },
      { pid: 4343, startedMs: INSTALLED + 60_000, args: "codex" },
    ]);
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("pid 4242");
    expect(row.detail).not.toContain("pid 4343");
    expect(row.detail).toContain("Workit 8.40.8");
    expect(row.detail).toContain("new Codex sessions load it");
  },
);

test.skipIf(process.platform === "win32")(
  "Given only a Codex app-server daemon older than the plugin install, Then doctor does not warn: it loads a new plugin version for new threads",
  () => {
    const row = codexDoctor("daemon", [
      {
        pid: 4444,
        startedMs: INSTALLED - 3_600_000,
        args: "/home/u/.codex/packages/app-server-daemon/releases/0.166.0/bin/codex app-server --listen unix:// --managed-daemon",
      },
      {
        pid: 4445,
        startedMs: INSTALLED - 3_600_000,
        args: "codex app-server daemon pid-update-loop",
      },
    ]);
    expect(row.status).toBe("info");
    expect(row.detail).not.toContain("pid 4444");
  },
);

test.skipIf(process.platform === "win32")(
  "Given fresh, unlistable or no Codex install, Then the codex_session_plugin row is info",
  () => {
    expect(codexDoctor("fresh", [{ pid: 1, startedMs: INSTALLED + 1, args: "codex" }]).status).toBe(
      "info",
    );
    expect(codexDoctor("none", null).status).toBe("info");
    expect(codexDoctor("absent", [], false).status).toBe("info");
  },
);

test.skipIf(process.platform === "win32")(
  "Given the app-server daemon the upgrade restarted (ps start 14:23:50.000, plugin dir 14:23:50.29), Then it counts as started after the install",
  () => {
    // ps lstart has one-second resolution: the restart lands in the same second as the install.
    const startedMs = Math.floor(INSTALLED / 1000) * 1000;
    expect(startedMs).toBeLessThan(INSTALLED);
    expect(
      codexDoctor("same-second", [{ pid: 7, startedMs, args: "codex app-server" }]).status,
    ).toBe("info");
    expect(
      codexDoctor("three-seconds", [{ pid: 8, startedMs: INSTALLED - 3_000, args: "codex" }])
        .status,
    ).toBe("warn");
  },
);

test("Given a spinner on a TTY, When synchronous work runs, Then the ticker draws during it and stops before the step line", () => {
  const writes: string[] = [];
  const events: string[] = [];
  const progress = createProgress({
    stream: { isTTY: true, write: (text) => void (events.push("write"), writes.push(text)) },
    env: {},
    setInterval: () => 0,
    clearInterval: () => {},
    proc: { pid: 1, on: () => {}, off: () => {}, kill: () => {} },
    spawnTicker: (label) => {
      events.push(`start ${label}`);
      return { stop: () => void events.push("stop") };
    },
  });
  progress.runSync("Planning the upgrade", () => events.push("work"));
  expect(events.filter((event) => event !== "write")).toEqual([
    "start Planning the upgrade",
    "work",
    "stop",
  ]);
  expect(writes.at(-1)).toContain("Planning the upgrade");
});

// The default runners, with no injected runner: executables at absolute paths
// (what planHostInstall emits for node and the npm CLI) must run as given.
const script = (file: string, body: string) => {
  write(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

test.skipIf(process.platform === "win32")(
  "Given an absolute executable path, Then both default runners run it, and a missing one reports why on stderr",
  async () => {
    const home = tempHome();
    try {
      const tool = script(path.join(home, "bin/tool"), 'echo "out $1"; echo "err" >&2; exit 3');
      const deps = { home, env: { PATH: path.join(home, "bin") } };
      const sync = runner(deps)(tool, ["x"]);
      const spawned = await asyncRunner(deps)(tool, ["x"]);
      for (const result of [sync, spawned]) {
        expect(result.status).toBe(3);
        expect(result.stdout).toContain("out x");
        expect(result.stderr).toContain("err");
      }
      const missing = path.join(home, "bin/missing");
      for (const result of [runner(deps)(missing, []), await asyncRunner(deps)(missing, [])]) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("does not exist or is not executable");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
