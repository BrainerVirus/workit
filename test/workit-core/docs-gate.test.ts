import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkDocsSurface,
  docsGate,
  formatDocsDriftRefusal,
  formatDocsUndocumentedWarning,
} from "@/packages/workit-core/src/core/docs-gate";
import type { ForkPoint } from "@/packages/workit-core/src/core/changelog-gate";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};

const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
};

const makeRepo = (baseFiles: Record<string, string>, headFiles: Record<string, string>) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "wk-docs-gate-"));
  dirs.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "alice");
  git(cwd, "config", "user.email", "alice@acme.test");
  git(cwd, "config", "commit.gpgsign", "false");
  writeFiles(cwd, baseFiles);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", "feature/change");
  writeFiles(cwd, headFiles);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "feat: change");
  return { cwd, base };
};

const forkOf =
  (base: string): (() => ForkPoint) =>
  () => ({
    remote: "origin",
    base: "main",
    baseRev: base,
    fork: base,
    staleBase: null,
    fetchError: null,
  });

test("Given a CLI registry that removes a verb and flag still named in docs/guides and README, When checkDocsSurface runs, Then it reports exact file and line numbers and formats a blocking refusal", () => {
  const baseRegistry = `export const VERBS = [
  {
    name: "pr",
    subcommands: [
      { name: "create", usage: "workit pr create [--title <t>] [--legacy-mode]" },
      { name: "archive", usage: "workit pr archive [<n>]" },
    ],
  },
];\n`;
  const headRegistry = `export const VERBS = [
  {
    name: "pr",
    subcommands: [
      { name: "create", usage: "workit pr create [--title <t>]" },
    ],
  },
];\n`;
  const { cwd, base } = makeRepo(
    {
      "packages/workit-cli/src/verbs/registry.ts": baseRegistry,
      "README.md": "# Acme\n\nUse `workit pr archive` to archive PRs.\n",
      "docs/guides/delivery.md": "# Delivery\n\nLine two.\nPass `--legacy-mode` when needed.\n",
    },
    {
      "packages/workit-cli/src/verbs/registry.ts": headRegistry,
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.hasSurface).toBe(true);
  expect(report.removed.map((item) => `${item.kind}:${item.name}`).toSorted()).toEqual([
    "flag:--legacy-mode",
    "verb:workit pr archive",
  ]);
  expect(report.removedDocumented.map((ref) => `${ref.item.name}@${ref.file}:${ref.line}`)).toEqual(
    ["--legacy-mode@docs/guides/delivery.md:4", "workit pr archive@README.md:3"],
  );
  const refusal = formatDocsDriftRefusal(report);
  expect(refusal.error).toContain("docs_drift_blocked");
  expect(refusal.error).toContain("README.md:3");
  expect(refusal.error).toContain("docs/guides/delivery.md:4");
});

test("Given a new flag mentioned ONLY in a skill file and docs/agents/, When checkDocsSurface runs, Then skill files and docs/agents/ do not count as user docs and the flag is reported undocumented", () => {
  const baseRegistry = `export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>]" }] }];\n`;
  const headRegistry = `export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>] [--strict-docs]" }] }];\n`;
  const { cwd, base } = makeRepo(
    {
      "packages/workit-cli/src/verbs/registry.ts": baseRegistry,
      "README.md": "# Acme\n\nBasic usage.\n",
    },
    {
      "packages/workit-cli/src/verbs/registry.ts": headRegistry,
      "packages/workit-core/skills/workit-ship/SKILL.md": "Use `--strict-docs` during shipping.\n",
      "docs/agents/testing.md": "Internal agent note about `--strict-docs`.\n",
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removedDocumented).toEqual([]);
  expect(report.addedUndocumented).toEqual([
    {
      kind: "flag",
      name: "--strict-docs",
      source: "packages/workit-cli/src/verbs/registry.ts",
    },
  ]);
  expect(report.userDocs).toEqual(["README.md"]);
  expect(formatDocsUndocumentedWarning(report)).toBe(
    "warning: docs: new public surface mentioned in no user doc: --strict-docs",
  );
});

test("Given a JSON config schema removing a documented key and adding an undocumented key, When checkDocsSurface runs, Then both are detected with exact line numbers", () => {
  const baseSchema = JSON.stringify(
    {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        workspaces: {
          type: "array",
          items: {
            type: "object",
            properties: {
              oldRetentionDays: { type: "number" },
              docs: { type: "string" },
            },
          },
        },
      },
    },
    null,
    2,
  );
  const headSchema = JSON.stringify(
    {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        workspaces: {
          type: "array",
          items: {
            type: "object",
            properties: {
              docs: { type: "string" },
              newRetentionPolicy: { type: "string" },
            },
          },
        },
      },
    },
    null,
    2,
  );
  const { cwd, base } = makeRepo(
    {
      "packages/workit-core/schemas/workspaces.json": `${baseSchema}\n`,
      "docs/guides/configuration.md": "# Config\n\nSet `oldRetentionDays` to prune logs.\n",
    },
    {
      "packages/workit-core/schemas/workspaces.json": `${headSchema}\n`,
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removedDocumented).toEqual([
    {
      item: {
        kind: "config-key",
        name: "oldRetentionDays",
        source: "packages/workit-core/schemas/workspaces.json",
      },
      file: "docs/guides/configuration.md",
      line: 3,
    },
  ]);
  expect(report.addedUndocumented).toEqual([
    {
      kind: "config-key",
      name: "newRetentionPolicy",
      source: "packages/workit-core/schemas/workspaces.json",
    },
  ]);
});

test("Given a repo with TS config-schemas.ts (no JSON schema files), When a config key is removed while README still names it, Then fallback TS extraction catches it", () => {
  const { cwd, base } = makeRepo(
    {
      "packages/workit-core/src/core/config-schemas.ts":
        "const configFileSchema = z.object({\n  legacyToggle: z.boolean().optional(),\n  locale: z.string().optional(),\n});\n",
      "README.md": "# Config\n\nConfigure `legacyToggle` in config.json.\n",
    },
    {
      "packages/workit-core/src/core/config-schemas.ts":
        "const configFileSchema = z.object({\n  locale: z.string().optional(),\n  strictMode: z.boolean().optional(),\n});\n",
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removedDocumented.map((ref) => `${ref.item.name}@${ref.file}:${ref.line}`)).toEqual(
    ["legacyToggle@README.md:3"],
  );
  expect(report.addedUndocumented.map((item) => item.name)).toEqual(["strictMode"]);
});

test("Given a repo that deletes its last JSON schema, When its TS schema still has the root `workspaces` key, Then the docs that name it are right", () => {
  const schema = "packages/workit-core/schemas/workspaces.json";
  const ts = "packages/workit-core/src/core/workspaces.ts";
  const zod = "const file = z.object({\n  workspaces: z.optional(z.array(entry)),\n});\n";
  const { cwd, base } = makeRepo(
    {
      [schema]: '{ "properties": { "workspaces": { "type": "array" } } }',
      [ts]: zod,
      "README.md": "# Config\n\nList them under `workspaces`.\n",
    },
    { "a.txt": "a" },
  );
  git(cwd, "rm", "-q", schema);
  git(cwd, "commit", "-qm", "chore: no schema");
  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removedDocumented).toEqual([]);
});

test("Given a generic JS/TS repo with package.json bin and exports, When an export is removed while custom docsPaths still imports it and a new bin is added undocumented, Then both are reported", () => {
  const basePkg = JSON.stringify(
    {
      name: "@acme/kit",
      bin: { "acme-cli": "dist/cli.js" },
      exports: { ".": "./dist/index.js", "./legacy": "./dist/legacy.js" },
    },
    null,
    2,
  );
  const headPkg = JSON.stringify(
    {
      name: "@acme/kit",
      bin: { "acme-cli": "dist/cli.js", "acme-admin": "dist/admin.js" },
      exports: { ".": "./dist/index.js", "./modern": "./dist/modern.js" },
    },
    null,
    2,
  );
  const { cwd, base } = makeRepo(
    {
      "package.json": `${basePkg}\n`,
      "docs/handbook/api.md":
        "# API\n\nImport from `@acme/kit/legacy` for old helpers.\nImport from `@acme/kit/modern` for new ones.\n",
    },
    {
      "package.json": `${headPkg}\n`,
    },
  );

  const report = checkDocsSurface(cwd, {
    baseRev: base,
    headRev: "HEAD",
    docsPaths: ["docs/handbook/**"],
  });
  expect(report.hasSurface).toBe(true);
  expect(report.removedDocumented.map((ref) => `${ref.item.name}@${ref.file}:${ref.line}`)).toEqual(
    ["./legacy@docs/handbook/api.md:3"],
  );
  // `./modern` is documented via `@acme/kit/modern`, while `acme-admin` bin is undocumented.
  expect(report.addedUndocumented.map((item) => `${item.kind}:${item.name}`)).toEqual([
    "bin:acme-admin",
  ]);
});

test("Given a repo with NO detectable public surface, When docsGate runs with docs=when-user-facing, Then existing Docs line behavior is preserved and skill/agent docs do not count as updated", () => {
  const { cwd, base } = makeRepo(
    { "src/app.ts": "export const x = 1;\n" },
    {
      "src/app.ts": "export const x = 2;\n",
      "docs/agents/internal.md": "# Internal\n",
      "packages/workit-core/skills/demo/SKILL.md": "# Skill\n",
    },
  );

  const unconfirmed = docsGate({
    cwd,
    mode: "when-user-facing",
    title: "feat: update app",
    body: "Changed x.",
    forkPoint: forkOf(base),
  });
  expect(unconfirmed).toEqual({ status: "unconfirmed" });

  const reported = docsGate({
    cwd,
    mode: "when-user-facing",
    title: "feat: update app",
    body: "Changed x.\n\nDocs: checked README.md; nothing changed.",
    forkPoint: forkOf(base),
  });
  expect(reported).toEqual({ status: "reported" });
});

test("Given pipe-separated subcommand aliases like `workit ledger list|show`, When checkDocsSurface compares base and head, Then both aliases are extracted without mid-word backtracking", () => {
  const baseRegistry = `export const VERBS = [
  { name: "ledger", subcommands: [{ name: "list", usage: "workit ledger list|show [--branch <b>]" }] },
];\n`;
  const headRegistry = `export const VERBS = [
  { name: "ledger", subcommands: [{ name: "list", usage: "workit ledger list [--branch <b>]" }] },
];\n`;
  const { cwd, base } = makeRepo(
    {
      "packages/workit-cli/src/verbs/registry.ts": baseRegistry,
      "README.md": "# Acme\n\nRun `workit ledger show` to inspect rows.\n",
    },
    {
      "packages/workit-cli/src/verbs/registry.ts": headRegistry,
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removed.map((item) => item.name)).toEqual(["workit ledger show"]);
  expect(report.added).toEqual([]);
  expect(report.removedDocumented.map((ref) => `${ref.item.name}@${ref.file}:${ref.line}`)).toEqual(
    ["workit ledger show@README.md:3"],
  );
});

test("Given config keys that share a leaf name across nested sections, When one is removed or added, Then bare-leaf matching is disabled so surviving/existing siblings never cause false blocks or false passes", () => {
  const baseSchema = JSON.stringify(
    {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        workspaces: {
          type: "array",
          items: {
            type: "object",
            properties: {
              releaseNotes: { type: "string" },
              customTimeout: { type: "number" },
              legacyTrack: {
                type: "object",
                properties: {
                  releaseNotes: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
    null,
    2,
  );
  const headSchema = JSON.stringify(
    {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        workspaces: {
          type: "array",
          items: {
            type: "object",
            properties: {
              releaseNotes: { type: "string" },
              customTimeout: { type: "number" },
              nextTrack: {
                type: "object",
                properties: {
                  customTimeout: { type: "number" },
                },
              },
            },
          },
        },
      },
    },
    null,
    2,
  );
  const { cwd, base } = makeRepo(
    {
      "packages/workit-core/schemas/workspaces.json": `${baseSchema}\n`,
      "README.md": "# Config\n\nSet `releaseNotes` to auto.\nSet `customTimeout` to 30.\n",
    },
    {
      "packages/workit-core/schemas/workspaces.json": `${headSchema}\n`,
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  // Removing `legacyTrack.releaseNotes` must NOT false-block on bare `` `releaseNotes` `` because top-level `releaseNotes` survives.
  expect(report.removedDocumented).toEqual([]);
  // Adding `nextTrack.customTimeout` must NOT false-pass on bare `` `customTimeout` `` because top-level `customTimeout` already existed.
  expect(report.addedUndocumented.map((item) => item.name)).toContain("nextTrack.customTimeout");
});

test("Given a removed nested key named like the root `workspaces` key, When docs still show the root key in an example, Then only the removed key's own name is reported", () => {
  const schema = (entry: Record<string, unknown>) =>
    `${JSON.stringify({
      type: "object",
      properties: {
        workspaces: { type: "array", items: { type: "object", properties: entry } },
      },
    })}\n`;
  const file = "packages/workit-core/schemas/workspaces.json";
  const docs = { type: "string" };
  const { cwd, base } = makeRepo(
    {
      [file]: schema({
        docs,
        pauses: { type: "object", properties: { workspaces: { type: "boolean" } } },
      }),
      "README.md": '# Config\n\n  "workspaces": [{ "docs": "off" }]\n\nSet `pauses.workspaces`.\n',
    },
    { [file]: schema({ docs }) },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  expect(report.removedDocumented.map((ref) => `${ref.item.name}@${ref.file}:${ref.line}`)).toEqual(
    ["pauses.workspaces@README.md:5"],
  );
});

test("Given exports, prose-word bins, and monorepo packages with matching subpath exports, When checkDocsSurface runs, Then markdown links and prose words do not false-match and monorepo exports do not collide", () => {
  const pkgA = JSON.stringify(
    { name: "@acme/a", exports: { ".": "./dist/index.js", "./utils": "./dist/utils.js" } },
    null,
    2,
  );
  const pkgBBase = JSON.stringify(
    {
      name: "@acme/b",
      bin: { dev: "dist/dev.js" },
      exports: {
        ".": "./dist/index.js",
        "./utils": "./dist/utils.js",
        "./config": "./dist/config.js",
      },
    },
    null,
    2,
  );
  const pkgBHead = JSON.stringify(
    {
      name: "@acme/b",
      bin: { run: "dist/run.js" },
      exports: { ".": "./dist/index.js" },
    },
    null,
    2,
  );
  const { cwd, base } = makeRepo(
    {
      "packages/a/package.json": `${pkgA}\n`,
      "packages/b/package.json": `${pkgBBase}\n`,
      "README.md": [
        "# Acme",
        "",
        "See [Config](./config.md) for settings, and run dev checks locally.",
        "Import `@acme/b/utils` for package B helpers.",
        "",
      ].join("\n"),
    },
    {
      "packages/b/package.json": `${pkgBHead}\n`,
    },
  );

  const report = checkDocsSurface(cwd, { baseRev: base, headRev: "HEAD" });
  // `./config` must NOT match `[Config](./config.md)`.
  // `dev` must NOT match ordinary prose "run dev checks locally".
  // `@acme/b`'s `./utils` MUST NOT be shadowed by `@acme/a`'s surviving `./utils`.
  expect(
    report.removedDocumented.map(
      (ref) => `${ref.item.pkgName}:${ref.item.name}@${ref.file}:${ref.line}`,
    ),
  ).toEqual(["@acme/b:./utils@README.md:4"]);
  // New bin `run` must NOT false-pass on prose word "run" — it is still undocumented.
  expect(report.addedUndocumented.map((item) => `${item.kind}:${item.name}`)).toEqual(["bin:run"]);
});
