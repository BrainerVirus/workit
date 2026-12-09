import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { WORKIT_METHOD_SKILLS } from "@/packages/workit-core/src/core/skill-manifests";

// Shared fixture builder for the offline doctor (DG-07/DG-08). Builds an
// against disposable files, never the real user config. Tests mutate files and
// re-run; cleanup removes the whole tree.

export type DoctorFixture = {
  root: string;
  home: string;
  configDir: string;
  stateDir: string;
  dev: string;
  cwd: string;
  opencodeConfig: string;
  cleanup: () => void;
};

const mk = (dir: string, ...parts: string[]): string => {
  const p = path.join(dir, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

export const makeDoctorFixture = (): DoctorFixture => {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "wk-doctor-"));
  const home = mk(root, "home");
  const configDir = mk(root, "config");
  const stateDir = mk(root, "state");
  const dev = mk(root, "dev");
  const cwd = mk(root, "work");

  const opencodeConfig = path.join(home, ".config", "opencode", "opencode.json");
  mkdirSync(path.dirname(opencodeConfig), { recursive: true });

  mk(dev, "packages", "workit-core");
  for (const skill of WORKIT_METHOD_SKILLS) {
    mk(dev, "packages", "workit-core", "skills", skill);
  }
  mk(dev, "packages", "workit-opencode", "src");
  mk(dev, "packages", "workit-opencode", "assets", "skills");
  mk(dev, "packages", "workit-cli", "src");
  mk(dev, "packages", "workit-cli", "assets", "templates");

  writeFileSync(
    path.join(dev, "packages", "workit-core", "package.json"),
    JSON.stringify({ name: "@workit-dev/core", version: "1.0.0" }),
  );
  for (const skill of WORKIT_METHOD_SKILLS) {
    writeFileSync(path.join(dev, "packages/workit-core/skills", skill, "SKILL.md"), "# skill\n");
    mkdirSync(path.join(dev, "packages/workit-opencode/assets/skills", skill), { recursive: true });
    writeFileSync(
      path.join(dev, "packages/workit-opencode/assets/skills", skill, "SKILL.md"),
      "# skill\n",
    );
  }
  const adapter = (name: string, extra: Record<string, string> = {}) =>
    JSON.stringify({
      name,
      version: "1.0.0",
      dependencies: { "@workit-dev/core": "workspace:*", ...extra },
    });
  writeFileSync(
    path.join(dev, "packages", "workit-opencode", "package.json"),
    adapter("@workit-dev/opencode", { "@opencode/plugin": "2.0.18" }),
  );
  writeFileSync(
    path.join(dev, "packages", "workit-cli", "package.json"),
    adapter("@workit-dev/cli"),
  );

  writeFileSync(
    path.join(dev, "packages", "workit-opencode", "src", "plugin.ts"),
    "export default {};\n",
  );
  writeFileSync(path.join(dev, "packages", "workit-cli", "src", "index.tsx"), "export {};\n");
  writeFileSync(
    path.join(dev, "packages", "workit-cli", "assets", "templates", "spec-template.md"),
    "# spec\n",
  );

  writeFileSync(
    opencodeConfig,
    JSON.stringify({ plugins: [`file://${dev}/packages/workit-opencode/src/plugin.ts`] }),
  );

  return {
    root,
    home,
    configDir,
    stateDir,
    dev,
    cwd,
    opencodeConfig,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

// A PATH-scoped bin dir carrying only node+bun (no git/flock), for the
// runtime/utility detection fixtures.
export const binDirWithRuntimes = (root: string): string => {
  const bin = mk(root, "path-bin");
  for (const name of ["node", "bun"]) {
    if (process.platform === "win32") {
      const target = Bun.which(name);
      if (target && existsSync(target)) {
        try {
          require("node:fs").symlinkSync(target, path.join(bin, `${name}.exe`));
          continue;
        } catch {
          try {
            copyFileSync(target, path.join(bin, `${name}.exe`));
          } catch {
            /* keep going */
          }
        }
      }
      continue;
    }
    const real = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" });
    const target = real.stdout?.trim();
    if (target) {
      try {
        require("node:fs").symlinkSync(target, path.join(bin, name));
      } catch {
        /* already linked */
      }
    }
  }
  return bin;
};
