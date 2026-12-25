// Doctor's version_mix check: the CLI and the plugins on different versions
// are a warning that names each part, in `workit doctor` and in the check that
// ends an upgrade.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { writeLaunchers } from "@/packages/workit-cli/src/install/owned";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (file: string, value: unknown, mode = 0o644) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  chmodSync(file, mode);
};

type Versions = { cli: string; claude: string; opencode: string; codex: string };

/** The four parts installed; the registry serves `latest` per package (null: it does not answer). */
const mixOf = (
  versions: Versions,
  latest: Partial<Record<"claude-code" | "opencode" | "codex", string>> | null,
  options: { only?: "upgrade"; pin?: string; owned?: string } = {},
) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-doctor-mix-"));
  homes.push(home);
  const bin = path.join(home, "npm-global/bin");
  write(path.join(bin, "workit"), `#!/bin/sh\necho ${versions.cli}\n`, 0o755);
  if (options.owned) {
    const root = path.join(home, ".local/share/workit");
    write(path.join(root, "versions", options.owned, "node_modules/@workit-dev/cli/package.json"), {
      name: "@workit-dev/cli",
      version: options.owned,
    });
    symlinkSync(path.join("versions", options.owned), path.join(root, "current"));
    writeLaunchers({ env: { HOME: home }, installNode: process.execPath });
  }
  const plugin = path.join(home, ".claude/plugins/cache/workit/workit", versions.claude);
  write(path.join(plugin, ".claude-plugin/plugin.json"), {
    name: "workit",
    repository: "https://github.com/BrainerVirus/workit",
  });
  write(path.join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2,
    plugins: {
      "workit@workit": [{ installPath: plugin, version: versions.claude, scope: "user" }],
    },
  });
  const cache = path.join(home, "oc-cache");
  write(path.join(cache, "node_modules/@workit-dev/opencode/package.json"), {
    name: "@workit-dev/opencode",
    version: versions.opencode,
  });
  write(path.join(home, ".config/opencode/opencode.json"), {
    plugins: [options.pin ?? "@workit-dev/opencode"],
  });
  write(path.join(home, ".codex/config.toml"), '[plugins."workit@workit"]\nenabled = true\n');
  write(
    path.join(
      home,
      ".codex/plugins/cache/workit/workit",
      versions.codex,
      ".codex-plugin/plugin.json",
    ),
    { name: "workit" },
  );
  const npm = path.join(home, "fake-npm");
  write(
    npm,
    `#!/bin/sh\ncase "$2" in\n${Object.entries(latest ?? {})
      .map(([part, version]) => `@workit-dev/${part}) echo ${version};;`)
      .join("\n")}\n*) exit 1;;\nesac\n`,
    0o755,
  );
  return runDoctor({
    host: "cli",
    ...(options.only ? { only: options.only } : {}),
    home,
    cwd: home,
    workspaceRoot: home,
    configDir: path.join(home, ".config/workit"),
    stateDir: path.join(home, ".local/state/workit"),
    opencodePackageCacheDir: cache,
    env: { HOME: home, PATH: bin, WORKIT_DOCTOR_STALE_REGISTRY_CMD: npm },
  }).checks.find((check) => check.id === "version_mix")!;
};

const MIX: Versions = { cli: "3.3.0", claude: "3.3.0", opencode: "4.0.0", codex: "4.0.0" };

for (const only of [undefined, "upgrade"] as const)
  test.skipIf(process.platform === "win32")(
    `Given a CLI and Claude Code behind OpenCode and Codex, When ${only ? "an upgrade's closing" : "the full"} doctor runs, Then it warns and names every part, though npm still serves the old version for them`,
    () => {
      const found = mixOf(
        MIX,
        { "claude-code": "3.3.0", opencode: "4.0.0", codex: "4.0.0" },
        only ? { only } : {},
      );
      expect(found.status).toBe("warn");
      expect(found.detail).toBe(
        "mixed versions: cli 3.3.0, claude-code 3.3.0, opencode 4.0.0, codex 4.0.0; cli, claude-code are behind 4.0.0",
      );
      expect(found.fix).toStartWith("workit upgrade ");
    },
  );

test("Given no more than one part, Then there is nothing to compare and no row", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-doctor-mix-none-"));
  homes.push(home);
  const { checks } = runDoctor({
    host: "cli",
    home,
    cwd: home,
    workspaceRoot: home,
    configDir: path.join(home, ".config/workit"),
    stateDir: path.join(home, ".local/state/workit"),
    env: { HOME: home, PATH: home },
  });
  expect(checks.some((check) => check.id === "version_mix")).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "Given all parts on one version, Then the check passes",
  () => {
    const one = { cli: "4.0.0", claude: "4.0.0", opencode: "4.0.0", codex: "4.0.0" };
    expect(mixOf(one, null).status).toBe("pass");
  },
);

test.skipIf(process.platform === "win32")(
  "Given Codex behind the rest, Then it is a mix when its package has a newer version or npm cannot say, and none when it is the package's newest",
  () => {
    const behind = { cli: "4.0.1", claude: "4.0.1", opencode: "4.0.1", codex: "4.0.0" };
    expect(mixOf(behind, { codex: "4.0.1" }).status).toBe("warn");
    expect(mixOf(behind, null).status).toBe("warn");
    const newest = mixOf(behind, { codex: "4.0.0" });
    expect(newest.status).toBe("pass");
    expect(newest.detail).toContain("codex 4.0.0");
  },
);

test.skipIf(process.platform === "win32")(
  "Given an exact OpenCode pin on another version, Then the pin is the user's choice and no mix",
  () => {
    const pinned = { cli: "4.0.0", claude: "4.0.0", opencode: "3.3.0", codex: "4.0.0" };
    expect(mixOf(pinned, null, { pin: "@workit-dev/opencode@3.3.0" }).status).toBe("pass");
    expect(mixOf(pinned, null).status).toBe("warn");
  },
);

test.skipIf(process.platform === "win32")(
  "Given the new CLI installed while PATH runs an older copy, Then the fix is about that copy, not another upgrade",
  () => {
    const found = mixOf(
      { cli: "3.3.0", claude: "4.0.0", opencode: "4.0.0", codex: "4.0.0" },
      null,
      { owned: "4.0.0" },
    );
    expect(found.status).toBe("warn");
    expect(found.detail).toContain("cli is behind 4.0.0");
    expect(found.fix).not.toContain("workit upgrade");
    expect(found.fix).toContain("npm-global/bin/workit");
  },
);
