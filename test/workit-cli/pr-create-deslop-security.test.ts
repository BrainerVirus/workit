import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1246: `workit pr create` runs fast diff-only deslop (recording `deslop.result`,
// blocking only on markers/bare suppressions/debug outside tests & CLI), diff
// secret scanning (allowlist read strictly from the base revision), and
// dependency/lockfile/workflow security signals.

setDefaultTimeout(60_000);

// Synthetic non-real GitHub-format token assembled at runtime so the test file
// itself holds no token literal.
const SYNTH_TOKEN = ["ghp", "k9M2p4Q7r1T8v3W6x5Z0a2B4c6D8e0F2g4H6"].join("_");

const fingerprint = (rule: string, filePath: string, lineText: string): string =>
  createHash("sha256")
    .update(`${rule}\0${filePath}\0${lineText.trim().replace(/\s+/gu, " ")}`, "utf8")
    .digest("hex");

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-deslop-sec-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr };
};

const pull = (head: string) =>
  JSON.stringify({
    number: 12,
    html_url: "https://github.com/o/r/pull/12",
    node_id: "PR_kwNode12",
    state: "open",
    merged: false,
    draft: false,
    title: "feat: x",
    base: { ref: "main" },
    head: { ref: "feature/x", sha: head },
    user: { login: "octo" },
  });

const routes: Record<string, Reply> = {
  "GET user": fixture("github/user.json"),
  "GET repos/o/r": fixture("github/repo.json"),
  "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
  "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
  "graphql find": fixture("github/find-none.json"),
  "POST repos/o/r/pulls": (call) =>
    JSON.stringify({
      number: 12,
      html_url: "https://github.com/o/r/pull/12",
      state: "open",
      head: { ref: call.vars.head, sha: "{{HEAD}}" },
    }),
  "GET repos/o/r/pulls/12": () => pull("{{HEAD}}"),
};

const posted = (calls: readonly Call[]): boolean =>
  calls.some((call) => call.method === "POST" && call.endpoint.endsWith("pulls"));

const writeFiles = (root: string, files: Record<string, string | Buffer>) => {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

/**
 * Sets up a forge repo with optional commits on `main` (base) and `feature/x`
 * (PR branch), pushed to the fake remote so `pr create` sees the real diff.
 */
const setup = (options: {
  baseFiles?: Record<string, string | Buffer>;
  branchFiles?: Record<string, string | Buffer>;
}) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const remoteGit = path.join(repo.root, "remote.git");

  if (options.baseFiles) {
    repo.git("switch", "-q", "main");
    repo.git("reset", "-q", "--hard", repo.base);
    writeFiles(repo.cwd, options.baseFiles);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "chore: base files");
    repo.git("push", "-q", remoteGit, "main");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("switch", "-q", "feature/x");
    repo.git("rebase", "-q", "main");
    repo.git("push", "-q", "--force", remoteGit, "feature/x");
    repo.git("update-ref", "refs/remotes/origin/feature/x", "HEAD");
  }

  if (options.branchFiles) {
    writeFiles(repo.cwd, options.branchFiles);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "feat: branch change");
    repo.git("push", "-q", "--force", remoteGit, "feature/x");
    repo.git("update-ref", "refs/remotes/origin/feature/x", "HEAD");
  }

  const head = repo.git("rev-parse", "HEAD");
  const subs = { ...repo.subs, "{{HEAD}}": head };
  const runner = replayRunner(routes, subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "acme", glob: `${repo.root.replaceAll("\\", "/")}/**` }],
    }),
  );
  return { repo, runner, head };
};

test("Given a clean branch diff with narration comments only, When pr create runs, Then the PR opens and records a clean deslop.result row without printing narration lines", async () => {
  const { repo, runner } = setup({
    branchFiles: {
      "src/calc.ts": [
        "export function sum(xs: number[]): number {",
        "  // start the accumulator at zero",
        "  let total = 0;",
        "  // add each item",
        "  for (const x of xs) total += x;",
        "  return total;",
        "}",
        "",
      ].join("\n"),
    },
  });
  const res = await run(
    ["pr", "create", "--base", "main", "--title", "feat: add sum", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  const data = JSON.parse(res.stdout).data;
  expect(data.deslop).toMatchObject({
    status: "clean",
    counts: { marker: 0, suppression: 0, debug: 0, narration: 2 },
  });
  expect(res.stdout).not.toContain("start the accumulator at zero");

  const ledger = readLedger(repo.cwd);
  expect(ledger.ok).toBe(true);
  const deslopRows = ledger.ok
    ? ledger.value.rows.filter((row) => row.type === "deslop.result")
    : [];
  expect(deslopRows).toHaveLength(1);
  expect(deslopRows[0]).toMatchObject({
    source: "pr.create",
    status: "clean",
    open: 0,
  });
});

test("Given a diff adding debugger outside tests/CLI, a bare suppression, or a TODO marker, When pr create runs, Then it refuses naming file and line and opens nothing; --no-deslop overrides and records the reason", async () => {
  const { repo, runner } = setup({
    branchFiles: {
      "src/service.ts": [
        "export function run() {",
        "  // TODO: clean this up",
        "  // eslint-disable-next-line no-console",
        "  debugger;",
        "  return 1;",
        "}",
        "",
      ].join("\n"),
    },
  });

  const refused = await run(
    ["pr", "create", "--base", "main", "--title", "feat: service", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(refused.code).toBe(3);
  expect(posted(runner.calls)).toBe(false);
  const payload = JSON.parse(refused.stdout);
  expect(payload.error).toContain("deslop_blocked");
  expect(payload.error).toContain("src/service.ts:2");
  expect(payload.error).toContain("src/service.ts:3");
  expect(payload.error).toContain("src/service.ts:4");
  expect(payload.data.reason).toBe("deslop_blocked");

  // Empty --no-deslop reason is a usage error.
  const emptySkip = await run(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--title",
      "feat: service",
      "--body",
      "Why: y",
      "--no-deslop",
      "   ",
    ],
    repo.cwd,
  );
  expect(emptySkip.code).toBe(2);
  expect(posted(runner.calls)).toBe(false);

  // Valid --no-deslop reason overrides and records the reason in `deslop.result`.
  const skipped = await run(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--title",
      "feat: service",
      "--body",
      "Why: y",
      "--no-deslop",
      "temporary migration shim tracked in #99",
      "--json",
    ],
    repo.cwd,
  );
  expect(skipped.code, skipped.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  expect(JSON.parse(skipped.stdout).data.deslop).toMatchObject({
    status: "skipped",
    skipped: true,
    reason: "temporary migration shim tracked in #99",
  });

  const ledger = readLedger(repo.cwd);
  expect(ledger.ok).toBe(true);
  const deslopRows = ledger.ok
    ? ledger.value.rows.filter((row) => row.type === "deslop.result")
    : [];
  expect(deslopRows.at(-1)).toMatchObject({
    source: "pr.create",
    status: "skipped",
    skipped: true,
    reason: "temporary migration shim tracked in #99",
  });
});

test("Given debugger or console.log inside tests or CLI files, When pr create runs, Then deslop does not refuse", async () => {
  const { repo, runner } = setup({
    branchFiles: {
      "test/helper.test.ts": "export function t() {\n  debugger;\n  console.log('ok');\n}\n",
      "src/cli/print.ts": "export function p() {\n  console.log('hello');\n}\n",
    },
  });
  const res = await run(
    ["pr", "create", "--base", "main", "--title", "test: helpers", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  expect(JSON.parse(res.stdout).data.deslop.status).toBe("clean");
});

test("Given a branch diff adding a provider-format secret token, When pr create runs, Then it refuses without printing the value even if the PR branch adds .workit/security-allow; an entry on the base branch suppresses it", async () => {
  const secretLine = `export const token = "${SYNTH_TOKEN}";`;
  const fp = fingerprint("github-token", "src/auth.ts", secretLine);

  // Case 1: PR branch tries to allowlist its own leaked secret -> MUST STILL REFUSE.
  const selfAllowed = setup({
    branchFiles: {
      "src/auth.ts": `${secretLine}\n`,
      ".workit/security-allow": `${fp} attempting to self-allow inside PR\n`,
    },
  });
  const refused = await run(
    ["pr", "create", "--base", "main", "--title", "feat: auth", "--body", "Why: y", "--json"],
    selfAllowed.repo.cwd,
  );
  expect(refused.code).toBe(3);
  expect(posted(selfAllowed.runner.calls)).toBe(false);
  expect(refused.stdout).not.toContain(SYNTH_TOKEN);
  expect(refused.stderr).not.toContain(SYNTH_TOKEN);
  const refusedJson = JSON.parse(refused.stdout);
  expect(refusedJson.error).toContain("secret_in_diff");
  expect(refusedJson.error).toContain("src/auth.ts:1");
  expect(refusedJson.error).toContain("a GitHub token");
  expect(refusedJson.data.hits[0]).toEqual({
    file: "src/auth.ts",
    line: 1,
    rule: "github-token",
    kind: "a GitHub token",
    fingerprint: fp,
  });

  // Case 2: Base branch (`main`) has `.workit/security-allow` with the matching fingerprint -> ALLOWS.
  const baseAllowed = setup({
    baseFiles: {
      ".workit/security-allow": `# Approved synthetic fixture\n${fp} verified non-live test fixture\n`,
    },
    branchFiles: {
      "src/auth.ts": `${secretLine}\n`,
    },
  });
  const allowed = await run(
    ["pr", "create", "--base", "main", "--title", "feat: auth", "--body", "Why: y", "--json"],
    baseAllowed.repo.cwd,
  );
  expect(allowed.code, allowed.stderr).toBe(0);
  expect(posted(baseAllowed.runner.calls)).toBe(true);
});

test("Given a binary file in the branch diff, When pr create runs, Then the secret scan skips binary files", async () => {
  const { repo, runner } = setup({
    branchFiles: {
      "assets/blob.bin": Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(SYNTH_TOKEN)]),
    },
  });
  const res = await run(
    ["pr", "create", "--base", "main", "--title", "chore: asset", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
});

test("Given package.json adding a git-URL dependency and postinstall script plus a dangerous workflow, When pr create runs, Then all dependency and workflow security signals are surfaced in output and --json", async () => {
  const basePkg = JSON.stringify(
    { name: "acme-app", dependencies: { lodash: "^4.17.21" } },
    null,
    2,
  );
  const nextPkg = JSON.stringify(
    {
      name: "acme-app",
      dependencies: {
        lodash: "^4.17.21",
        "acme-tool": "git+https://github.com/acme/tool.git#v1",
      },
      scripts: {
        postinstall: "node scripts/setup.js",
      },
    },
    null,
    2,
  );
  const workflow = [
    "name: Triage",
    "on:",
    "  pull_request_target:",
    "    types: [opened]",
    "permissions: write-all",
    "jobs:",
    "  triage:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Print title",
    '        run: echo "${{ github.event.issue.title }}"',
    "",
  ].join("\n");

  const { repo, runner } = setup({
    baseFiles: { "package.json": `${basePkg}\n` },
    branchFiles: {
      "package.json": `${nextPkg}\n`,
      "bun.lock": '{"lockfileVersion": 1, "packages": {}}\n',
      ".github/workflows/triage.yml": workflow,
    },
  });

  const jsonRes = await run(
    ["pr", "create", "--base", "main", "--title", "ci: add triage", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(jsonRes.code, jsonRes.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  const signals = JSON.parse(jsonRes.stdout).data.securitySignals;
  expect(signals).toBeDefined();
  expect(signals.dependencies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "added-dependency", name: "acme-tool" }),
      expect.objectContaining({ kind: "git-or-url-source", name: "acme-tool" }),
      expect.objectContaining({ kind: "lifecycle-script", script: "postinstall" }),
    ]),
  );
  expect(signals.lockfiles).toEqual(["bun.lock"]);
  expect(signals.workflows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        file: ".github/workflows/triage.yml",
        kind: "workflow-pull-request-target",
      }),
      expect.objectContaining({
        file: ".github/workflows/triage.yml",
        kind: "workflow-write-all",
      }),
      expect.objectContaining({
        file: ".github/workflows/triage.yml",
        kind: "workflow-event-in-run",
      }),
    ]),
  );
  expect(signals.warnings.join("\n")).toContain("acme-tool");
  expect(signals.warnings.join("\n")).toContain("postinstall");
  expect(signals.warnings.join("\n")).toContain("pull_request_target");
  expect(signals.warnings.join("\n")).toContain("permissions: write-all");
  expect(signals.warnings.join("\n")).toContain("github.event.issue.title");

  // Human output also surfaces the security warnings directly.
  const humanRes = await run(
    ["pr", "create", "--base", "main", "--title", "ci: add triage", "--body", "Why: y"],
    repo.cwd,
  );
  expect(humanRes.code, humanRes.stderr).toBe(0);
  expect(humanRes.stdout).toContain("warning: security:");
  expect(humanRes.stdout).toContain("postinstall");
  expect(humanRes.stdout).toContain("pull_request_target");
  expect(humanRes.stdout).toContain("permissions: write-all");
});

test("Given unparsed workflow YAML with anchors, flow-collection pull_request_target and canonical safe env: beside - run: |, When pr create runs, Then flow pull_request_target is flagged and safe env: does not false-fire", async () => {
  const flowArrayWorkflow = [
    "name: FlowArray",
    "x-defaults: &defaults",
    "  runs-on: ubuntu-latest",
    "on: [push, pull_request_target]",
    "jobs:",
    "  safe:",
    "    <<: *defaults",
    "    steps:",
    "      - run: |",
    '          echo "$TITLE"',
    "        env:",
    "          TITLE: ${{ github.event.issue.title }}",
    "",
  ].join("\n");
  const flowMapWorkflow = [
    "name: FlowMap",
    "x-defaults: &defaults",
    "  runs-on: ubuntu-latest",
    "on: { pull_request_target: {} }",
    "jobs:",
    "  unsafe:",
    "    <<: *defaults",
    "    steps:",
    "      - run: |",
    '          echo "${{ github.event.comment.body }}"',
    "",
  ].join("\n");

  const { repo } = setup({
    branchFiles: {
      ".github/workflows/flow-array.yml": flowArrayWorkflow,
      ".github/workflows/flow-map.yml": flowMapWorkflow,
    },
  });

  const res = await run(
    ["pr", "create", "--base", "main", "--title", "ci: anchors", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  const workflows = JSON.parse(res.stdout).data.securitySignals.workflows as Array<{
    file: string;
    kind: string;
    detail: string;
  }>;
  expect(workflows).toEqual([
    {
      file: ".github/workflows/flow-array.yml",
      kind: "workflow-pull-request-target",
      detail: "uses pull_request_target",
    },
    {
      file: ".github/workflows/flow-map.yml",
      kind: "workflow-pull-request-target",
      detail: "uses pull_request_target",
    },
    {
      file: ".github/workflows/flow-map.yml",
      kind: "workflow-event-in-run",
      detail: "interpolates ${{ github.event.comment.body }} inside run:",
    },
  ]);
});

test("Given a standard npm package-lock.json with funding.url and homepage pointing to GitHub, When pr create runs, Then only non-registry resolved entries emit git-or-url-source", async () => {
  const lock = JSON.stringify(
    {
      name: "acme",
      lockfileVersion: 3,
      packages: {
        "node_modules/pkg": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
          funding: { type: "github", url: "https://github.com/sponsors/acme" },
          homepage: "https://github.com/acme/pkg",
          bugs: { url: "https://github.com/acme/pkg/issues" },
        },
      },
    },
    null,
    2,
  );

  const { repo } = setup({
    branchFiles: { "package-lock.json": `${lock}\n` },
  });
  const res = await run(
    ["pr", "create", "--base", "main", "--title", "chore: lock", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  const signals = JSON.parse(res.stdout).data.securitySignals;
  expect(signals.lockfiles).toEqual(["package-lock.json"]);
  expect(signals.dependencies).toEqual([]);
});

test("Given two different multi-line PEM private keys at the same path and line, When the first is allowlisted on base, Then the second still refuses because its fingerprint hashes the key material", async () => {
  const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const footer = ["-----END", "PRIVATE KEY-----"].join(" ");
  const keyA = `${header}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n${footer}`;
  const keyB = `${header}\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSi\n${footer}`;
  const fpA = fingerprint(
    "private-key",
    "src/key.pem",
    `${header}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj`,
  );

  const { repo } = setup({
    baseFiles: {
      ".workit/security-allow": `${fpA} approved synthetic key A\n`,
    },
    branchFiles: {
      "src/key.pem": `${keyB}\n`,
    },
  });
  const res = await run(
    ["pr", "create", "--base", "main", "--title", "feat: key", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(res.code).toBe(3);
  const payload = JSON.parse(res.stdout);
  expect(payload.error).toContain("secret_in_diff");
  expect(payload.data.hits[0].fingerprint).not.toBe(fpA);
  expect(keyA).not.toBe(keyB);
});
