import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SUPPORT_MATRIX } from "@/packages/workit-core/src/core/support-matrix";
import {
  extractTarball,
  installPackedPackage,
  isolatedEnv,
  packWorkspacePackages,
  REPO_ROOT,
} from "@/test/shared/helpers/packages";
import {
  WORKIT_METHOD_SKILLS,
  WORKIT_SKILL_ALIASES,
} from "@/packages/workit-core/src/core/skill-manifests";

// Task 7 packed-runtime gate: from EXTRACTED tarballs with repository node_modules
// unavailable, the packaged adapters load/boot under plain Node without Bun or a
// monorepo. Everything must resolve package-locally.

const CORE = "@workit-dev/core";
const OPENCODE = "@workit-dev/opencode";
const CLI = "@workit-dev/cli";

const byName = (packs: ReturnType<typeof packWorkspacePackages>, name: string) =>
  packs.find((p) => p.packageName === name)!;

const tmp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));

// CA-07: the SDK helper/schema runtime is bundled into dist/plugin.js, so the
// packed plugin loads standalone — no stub @opencode-ai/plugin is written and
// no runtime import of it may remain in the bundle.
test(
  "opencode plugin loads from dist/plugin.js with no runtime @opencode-ai/plugin dependency",
  async () => {
    const packs = packWorkspacePackages();
    const install = tmp("wk-runtime-opencode-");
    try {
      const nm = path.join(install, "node_modules");
      mkdirSync(nm, { recursive: true });
      installPackedPackage(nm, byName(packs, OPENCODE));

      const entry = path.join(install, "node_modules", OPENCODE, "dist", "plugin.js");
      expect(existsSync(entry)).toBe(true);
      const bundle = readFileSync(entry, "utf8");
      expect(bundle, "dist/plugin.js").not.toMatch(
        /(?:from\s+|import\s*\(\s*)\s*["']@opencode-ai\/plugin["']/,
      );
      // The V2 SDK is build-time only: its used runtime (Plugin.define) is
      // inlined, so the packed artifact imports no @opencode/* package.
      expect(bundle, "dist/plugin.js").not.toMatch(/(?:from\s+|import\s*\(\s*)\s*["']@opencode\//);

      const mod = await import(pathToFileURL(entry).href);
      expect(typeof mod.default).toBe("object");
      // V2 only: the retired V1 `server()` entry must not come back.
      expect(Object.keys(mod.default).toSorted()).toEqual(["id", "setup"]);
      expect(mod.default.id).toBe("workit");
      expect(typeof mod.default.setup).toBe("function");

      // Asset resolution must survive bundling: V2 skill registration points
      // at the installed package's packaged skills.
      const packageDir = path.join(install, "node_modules", OPENCODE);
      const skillsPath = path.join(packageDir, "assets", "skills");

      const skills: Array<{ id: string; path: string; content: string }> = [];
      const commands: Array<{ name: string }> = [];
      const fake = {
        location: { directory: packageDir },
        session: {
          get: async () => null,
          hook: async () => {},
          prompt: async () => {},
        },
        permission: { hook: async () => {} },
        event: {
          subscribe: (input: { signal: AbortSignal }) => ({
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                while (!input.signal.aborted) await Bun.sleep(5);
                return { done: true, value: undefined };
              },
            }),
          }),
        },
        tool: { transform: async () => {}, hook: async () => {} },
        skill: {
          list: async () => ({ data: [] }),
          transform: async (fn: (editor: unknown) => void) =>
            fn({ list: () => skills, add: (skill: any) => skills.push(skill) }),
        },
        command: {
          list: async () => ({ data: [] }),
          transform: async (fn: (editor: unknown) => void) =>
            fn({ add: (command: any) => commands.push(command) }),
        },
      };
      const cleanup = await mod.default.setup(fake);
      if (typeof cleanup === "function") cleanup();
      expect(skills).toHaveLength(WORKIT_METHOD_SKILLS.length);
      expect(commands.map(({ name }) => name).toSorted()).toEqual(
        [...Object.keys(WORKIT_SKILL_ALIASES), "workit-catch-up", "workit-next-model"].toSorted(),
      );
      for (const skill of skills) {
        expect(existsSync(skill.path), skill.id).toBe(true);
        expect(realpathSync(skill.path).startsWith(realpathSync(skillsPath)), skill.id).toBe(true);
        expect(skill.content.length, skill.id).toBeGreaterThan(100);
      }
    } finally {
      rmSync(install, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "cli --help runs under node from the extracted package and exits 0",
  async () => {
    const packs = packWorkspacePackages();
    const install = tmp("wk-runtime-cli-");
    const home = tmp("wk-runtime-cli-home-");
    try {
      const nm = path.join(install, "node_modules");
      mkdirSync(nm, { recursive: true });
      installPackedPackage(nm, byName(packs, CLI));
      const cliDir = path.join(nm, CLI);
      const env = isolatedEnv(home);

      const res = spawnSync("node", [path.join(cliDir, "dist", "index.js"), "--help"], {
        cwd: cliDir,
        env,
        encoding: "utf8",
      });
      expect(res.status, res.stderr ?? "").toBe(0);
      expect(res.stdout).toContain("workit");
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "packed tarball locations never reference the repository checkout",
  () => {
    const packs = packWorkspacePackages();
    const normalized = REPO_ROOT.split(path.sep).join("/");
    for (const pack of packs) {
      expect(pack.tarball, pack.packageName).not.toContain(normalized);
    }
  },
  { timeout: 60_000 },
);

// Tool-rename runtime gate: the EXTRACTED installed package (what a host actually
// reads) ships only renamed workit_* tool identifiers in its skill/template/
// vendor markdown.
test(
  "extracted adapter packages ship no live workflow_ tool references in skills/templates/vendor",
  () => {
    const live = /\bworkflow_[a-z0-9_]+\b/;
    const contentTrees = ["skills/", "templates/", "vendor/"];
    const walkMd = (dir: string, visit: (file: string) => void): void => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walkMd(p, visit);
        else if (entry.name.endsWith(".md")) visit(p);
      }
    };
    const packs = packWorkspacePackages();
    for (const name of [CORE, OPENCODE, CLI]) {
      const { root, packageDir } = extractTarball(byName(packs, name).tarball);
      try {
        const offenders: string[] = [];
        for (const tree of contentTrees) {
          walkMd(path.join(packageDir, tree), (file) => {
            const m = live.exec(readFileSync(file, "utf8"));
            if (m) offenders.push(`${path.relative(packageDir, file)}: ${m[0]}`);
          });
        }
        expect(offenders, `${name} installed tree`).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
  { timeout: 60_000 },
);

test(
  "declared platform matrix is pinned across CI, engines, and lockfiles (PT-11/PT-12)",
  () => {
    // The support matrix is the single source of truth for the published
    // toolchain. No Deno is advertised anywhere in the repo surface. (The OS list
    // itself is asserted via ci.yml below and in manifests.test.ts.)

    const ci = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain(SUPPORT_MATRIX.bun);
    // NODE_MINIMUM/NODE_CURRENT pinning is asserted exactly in manifests.test.ts.
    expect(ci).not.toMatch(/[Dd]eno/);

    const lock = readFileSync(path.join(REPO_ROOT, "bun.lock"), "utf8");
    expect(lock).toContain(SUPPORT_MATRIX.bun);
    expect(lock).toContain(SUPPORT_MATRIX.opencode.current);
  },
  { timeout: 60_000 },
);
