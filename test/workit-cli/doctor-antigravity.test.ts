// workit doctor's Antigravity row: the plugin, and the `agy` version it needs.
// And the help of the verbs that take a host: every host the verb takes is named.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDoctor, type DoctorCheck } from "@/packages/workit-cli/src/admin/doctor";
import { run as install } from "@/packages/workit-cli/src/verbs/install";
import { run as uninstall } from "@/packages/workit-cli/src/verbs/uninstall";
import { VERBS } from "@/packages/workit-cli/src/verbs/registry";
import cliPkg from "@/packages/workit-cli/package.json" with { type: "json" };

const scratch = mkdtempSync(path.join(tmpdir(), "workit-doctor-antigravity-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
/** The Antigravity row for a home with the plugin, where `agy --version` prints `prints` (null: no agy). */
const row = (prints: string | null, plugin = true): DoctorCheck => {
  const home = path.join(scratch, `home-${++n}`);
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  if (plugin) {
    const dir = path.join(home, ".gemini", "config", "plugins", "workit");
    mkdirSync(path.join(dir, "dist"), { recursive: true });
    writeFileSync(
      path.join(dir, "package.json"),
      '{"name":"@workit-dev/antigravity","version":"5.1.0"}',
    );
    for (const file of ["plugin.json", "hooks.json", "dist/workit-hook.js"])
      writeFileSync(path.join(dir, file), "{}");
  }
  if (prints !== null) {
    const windows = process.platform === "win32";
    const agy = path.join(bin, windows ? "agy.cmd" : "agy");
    writeFileSync(agy, windows ? `@echo ${prints}\r\n` : `#!/bin/sh\necho '${prints}'\n`);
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
