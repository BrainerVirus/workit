import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SUPPORT_MATRIX } from "@/packages/workit-core/src/core/support-matrix";
import { packWorkspacePackages, readTarballFile, REPO_ROOT } from "@/test/shared/helpers/packages";

// Task 8 manifest gate (RR-07 / PT-10 / RR-10 / PT-11 / PT-12): the shipped
// OpenCode manifests are package-relative and invoke Node explicitly,
// and the pinned toolchain/support-matrix constants declared in CI and in the
// package metadata stay in sync with SUPPORT_MATRIX. Deno is never advertised.

const OPENCODE = "@workit-dev/opencode";

const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller-typed JSON fixture reader
const json = <T>(rel: string) => JSON.parse(read(rel)) as T;

const byName = (packs: ReturnType<typeof packWorkspacePackages>, name: string) =>
  packs.find((p) => p.packageName === name)!;

// N19: every host plugin manifest ships the package's own version, committed
// and packed, so a release sync that skips one of them fails here.
test(
  "every host plugin.json carries its package version, committed and packed",
  () => {
    const packs = packWorkspacePackages();
    for (const [dir, manifest] of [
      ["workit-codex", ".codex-plugin/plugin.json"],
      ["workit-claude-code", ".claude-plugin/plugin.json"],
      ["workit-antigravity", "plugin.json"],
    ] as const) {
      const pkg = json<{ name: string; version: string }>(`packages/${dir}/package.json`);
      const committed = json<{ version?: string }>(`packages/${dir}/${manifest}`);
      expect(committed.version, `${dir} committed`).toBe(pkg.version);
      const packed = JSON.parse(readTarballFile(byName(packs, pkg.name).tarball, manifest)) as {
        version?: string;
      };
      expect(packed.version, `${dir} packed`).toBe(pkg.version);
    }
  },
  { timeout: 60_000 },
);

// N19: dist/ bundles workit-core (and workit-mcp) into every adapter, so a
// runtime dependency on them only makes npm install a copy nothing loads and
// nests node_modules under a global CLI. workit-mcp keeps core: it exports
// src/ that imports core. The CLI names workit-opencode only as a pin string.
test(
  "adapters that bundle workspace packages declare them as devDependencies only",
  () => {
    for (const dir of ["workit-cli", "workit-codex", "workit-opencode"]) {
      const pkg = json<{
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }>(`packages/${dir}/package.json`);
      const runtime = Object.keys(pkg.dependencies ?? {}).filter((name) =>
        name.startsWith("@workit-dev/"),
      );
      expect(runtime, dir).toEqual([]);
      expect(pkg.devDependencies?.["@workit-dev/core"], dir).toBe("workspace:*");
    }
  },
  { timeout: 60_000 },
);

test(
  "opencode package.json ships a package-relative plugin entry and pins the SDK build-only",
  () => {
    const pkg = json<{
      main: string;
      exports: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      engines?: { node?: string };
    }>("packages/workit-opencode/package.json");
    expect(pkg.main).toBe("./dist/plugin.js");
    expect(Object.values(pkg.exports)).toContain("./dist/plugin.js");
    expect(pkg.dependencies?.["@opencode-ai/plugin"]).toBeUndefined();
    expect(pkg.devDependencies?.["@opencode-ai/plugin"]).toBeUndefined();
    expect(pkg.devDependencies?.["@opencode/plugin"]).toBe(SUPPORT_MATRIX.opencode.current);
    expect(pkg.engines?.node).toBe(`>=${SUPPORT_MATRIX.node.minimum}`);
  },
  { timeout: 60_000 },
);

test(
  "all platform packages declare the Node minimum and publish no OpenCode SDK runtime dependency",
  () => {
    const packs = packWorkspacePackages();
    for (const name of [OPENCODE]) {
      const raw = readTarballFile(byName(packs, name).tarball, "package.json");
      const pkg = JSON.parse(raw) as {
        engines?: { node?: string };
        dependencies?: Record<string, string>;
      };
      expect(pkg.engines?.node, name).toBe(`>=${SUPPORT_MATRIX.node.minimum}`);
      if (name === OPENCODE) {
        expect(pkg.dependencies?.["@opencode-ai/plugin"], name).toBeUndefined();
      }
    }
    const cli = json<{ engines?: { node?: string } }>("packages/workit-cli/package.json");
    expect(cli.engines?.node).toBe(`>=${SUPPORT_MATRIX.node.minimum}`);
  },
  { timeout: 60_000 },
);

test(
  "every workflow reads Bun and Node from the one place each version stands, and ci.yml pins the hosts",
  () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain(`OPENCODE_MINIMUM: "${SUPPORT_MATRIX.opencode.minimum}"`);
    expect(ci).toContain(`OPENCODE_CURRENT: "${SUPPORT_MATRIX.opencode.current}"`);
    for (const os of SUPPORT_MATRIX.os) {
      expect(ci).toContain(os);
    }
    expect(json<{ packageManager: string }>("package.json").packageManager).toBe(
      `bun@${SUPPORT_MATRIX.bun}`,
    );
    expect(read(".node-version").trim()).toBe(SUPPORT_MATRIX.node.current);
    for (const name of readdirSync(path.join(REPO_ROOT, ".github/workflows"))) {
      const workflow = read(`.github/workflows/${name}`);
      const inputs = (action: string) =>
        workflow
          .split(`uses: ${action}@`)
          .slice(1)
          .map((step) => /\b(?:bun|node)-version(?:-file)?: .+/.exec(step)?.[0]);
      for (const input of inputs("oven-sh/setup-bun"))
        expect(input, name).toBe("bun-version-file: package.json");
      for (const input of inputs("actions/setup-node"))
        expect(input, name).toBe("node-version-file: .node-version");
    }
    expect(ci).not.toMatch(/[Dd]eno/);
  },
  { timeout: 60_000 },
);

test(
  "bun.lock pins the declared Bun types and the current OpenCode SDK",
  () => {
    const lock = read("bun.lock");
    expect(lock).toContain(`"@types/bun": "${SUPPORT_MATRIX.bun}"`);
    expect(lock).toContain(`"@opencode/plugin": "${SUPPORT_MATRIX.opencode.current}"`);
  },
  { timeout: 60_000 },
);
