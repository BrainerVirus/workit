// Unit tests for workit-core/src/machine (4-family scanner, manifest & drift,
// TLA-ts runner, concurrency diff signals, and selective PR advisory).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { concurrencyDiffSignals } from "@/packages/workit-core/src/core/policy/signals";
import {
  checkModelDrift,
  loadMachinesManifest,
  MACHINES_MANIFEST_PATH,
  machinesForFiles,
} from "@/packages/workit-core/src/machine/manifest";
import { prMachineAdvisory } from "@/packages/workit-core/src/machine/pr-gate";
import { checkMachines } from "@/packages/workit-core/src/machine/runner";
import {
  scanRepositoryMachines,
  scanSourceForMachines,
} from "@/packages/workit-core/src/machine/scan";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { modelTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(modelTimeout());

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix = "wk-machine-") => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) => {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};

test("Given source files exercising each of the 4 families, When scanned, Then each family fires with its exact weight and comments never fire", () => {
  // Comment-only mentions must score 0.
  const commentsOnly = [
    "// BEGIN EXCLUSIVE, O_EXCL, Atomics.wait, setInterval heartbeat spool.lock",
    "/* type JobState = 'a' | 'b' | 'c'; await readFileSync writeFileSync */",
    "export const add = (a: number, b: number) => a + b;",
  ].join("\n");
  expect(scanSourceForMachines("src/clean.ts", commentsOnly)).toMatchObject({
    score: 0,
    families: [],
  });

  // F1 Locks/Leases (weight 2)
  const lockCode = [
    'import fs from "node:fs";',
    'export function grab(p: string) { return fs.openSync(p, "wx"); }',
  ].join("\n");
  expect(scanSourceForMachines("src/lock.ts", lockCode)).toMatchObject({
    score: 2,
    families: ["locks"],
  });

  // F2 Read->Yield->Write TOCTOU (weight 2)
  const toctouCode = [
    'import fs from "node:fs";',
    "export async function update(file: string, ask: () => Promise<string>) {",
    '  const cur = fs.readFileSync(file, "utf8");',
    "  const next = await ask();",
    "  if (cur !== next) fs.writeFileSync(file, next);",
    "}",
  ].join("\n");
  expect(scanSourceForMachines("src/toctou.ts", toctouCode)).toMatchObject({
    score: 2,
    families: ["toctou"],
  });

  // F3 State Machine (>=3 union variants, weight 1)
  const smCode = 'export type JobStatus = "queued" | "running" | "failed" | "done";\n';
  expect(scanSourceForMachines("src/sm.ts", smCode)).toMatchObject({
    score: 1,
    families: ["state_machine"],
  });

  // F3 State Machine (>=3 coupled lifecycle booleans, weight 1)
  const boolCode = [
    "let running = false;",
    "let paused = false;",
    "let closed = false;",
    "export const state = () => ({ running, paused, closed });",
  ].join("\n");
  expect(scanSourceForMachines("src/bools.ts", boolCode)).toMatchObject({
    score: 1,
    families: ["state_machine"],
  });

  // F4 Queues/Spools/Heartbeats + mutation (weight 1)
  const queueCode = [
    'import fs from "node:fs";',
    "export function beat(file: string) {",
    "  return setInterval(() => fs.utimesSync(file, new Date(), new Date()), 1000);",
    "}",
  ].join("\n");
  expect(scanSourceForMachines("src/queue.ts", queueCode)).toMatchObject({
    score: 1,
    families: ["queues"],
  });

  // Combined file scores sum of unique family weights (2 + 2 + 1 + 1 = 6)
  const combined = `${lockCode}\n${toctouCode}\n${smCode}\n${queueCode}\n`;
  expect(scanSourceForMachines("src/all.ts", combined)).toMatchObject({
    score: 6,
    families: ["locks", "toctou", "state_machine", "queues"],
  });
});

test("Given a repo with manifest, modeled/drifted/unmodeled files and ignored dirs, When scanned, Then statuses and notLookedAt are exact", () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, ".workit"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "test"), { recursive: true });
  mkdirSync(path.join(dir, "dist"), { recursive: true });

  writeFileSync(
    path.join(dir, "src/covered.ts"),
    'import fs from "node:fs";\nexport function takeLock(p: string) { fs.openSync(p, "wx"); }\n',
  );
  writeFileSync(
    path.join(dir, "src/drifted.ts"),
    'import fs from "node:fs";\nexport function renamedLock(p: string) { fs.openSync(p, "wx"); }\n',
  );
  writeFileSync(
    path.join(dir, "src/unmodeled.ts"),
    [
      'import fs from "node:fs";',
      'export type LockPhase = "idle" | "held" | "reaping";',
      "export async function claim(f: string, wait: () => Promise<void>) {",
      '  const x = fs.readFileSync(f + ".lock", "utf8");',
      "  await wait();",
      '  fs.renameSync(f + ".lock", f + ".old");',
      "  return x;",
      "}",
    ].join("\n"),
  );
  writeFileSync(path.join(dir, "test/covered.test.ts"), 'fs.openSync("a", "wx");\n');
  writeFileSync(path.join(dir, "dist/bundle.js"), 'fs.openSync("a", "wx");\n');
  writeFileSync(
    path.join(dir, "test/ok.tla.ts"),
    "let n = 0;\n/** Code: `takeLock` */\nexport const take = () => { if (n < 1) n += 1; };\nexport const small = () => n < 2;\n",
  );
  writeFileSync(
    path.join(dir, "test/drift.tla.ts"),
    "let n = 0;\n/** Code: `oldLock` */\nexport const take = () => { if (n < 1) n += 1; };\nexport const extraStep = () => {};\nexport const small = () => n < 2;\n",
  );
  writeFileSync(
    path.join(dir, MACHINES_MANIFEST_PATH),
    JSON.stringify({
      version: 1,
      machines: [
        {
          id: "ok-model",
          file: "test/ok.tla.ts",
          sources: ["src/covered.ts"],
          invariants: ["small"],
        },
        {
          id: "drift-model",
          file: "test/drift.tla.ts",
          sources: ["src/drifted.ts"],
          invariants: ["small"],
        },
      ],
    }),
  );

  const report = scanRepositoryMachines(dir);
  expect(report.manifestLoaded).toBe(true);
  expect(report.candidates.map((c) => [c.file, c.status, c.score])).toEqual([
    ["src/unmodeled.ts", "unmodeled", 5],
    ["src/covered.ts", "covered", 2],
    ["src/drifted.ts", "drifted", 2],
  ]);
  expect(report.candidates.find((c) => c.file === "src/drifted.ts")?.driftDetails).toEqual(
    expect.arrayContaining([
      expect.stringContaining("oldLock"),
      expect.stringContaining("unmapped exports (extraStep)"),
    ]),
  );
  expect(report.notLookedAt.map((n) => n.category)).toEqual(
    expect.arrayContaining(["tests", "models"]),
  );
});

test("Given a repo with .workit/machines.json, When checkMachines runs with --changed matching nothing, Then it skips everything in 0 ms; when a model is targeted it checks drift and runs tla", async () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, ".workit"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "models"), { recursive: true });

  writeFileSync(path.join(dir, "src/counter.ts"), "export const add = (n: number) => n + 1;\n");
  writeFileSync(
    path.join(dir, "models/counter.tla.ts"),
    [
      'const STEP = "one" as "one" | "two";',
      "let count = 0;",
      "/** Code: `add` */",
      "export const add = () => {",
      '  if (count < 2) count += STEP === "one" ? 1 : 3;',
      "};",
      "export const small = () => count < 3;",
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, MACHINES_MANIFEST_PATH),
    JSON.stringify({
      version: 1,
      machines: [
        {
          id: "counter",
          file: "models/counter.tla.ts",
          sources: ["src/counter.ts"],
          invariants: ["small"],
          bugs: [{ name: "steps of three", set: { STEP: "two" }, breaks: ["small"] }],
        },
      ],
    }),
  );

  const loaded = loadMachinesManifest(dir);
  expect(loaded.ok).toBe(true);
  expect(machinesForFiles(loaded.ok ? loaded.manifest! : { machines: [] }, ["README.md"])).toEqual(
    [],
  );
  expect(
    checkModelDrift(dir, loaded.ok ? loaded.manifest!.machines[0] : ({} as never)).status,
  ).toBe("ok");

  // --changed matching nothing -> 0 ms, 0 matched
  const skipped = await checkMachines(dir, { changed: true, changedFiles: ["README.md"] });
  expect(skipped).toMatchObject({ status: "ok", matched: 0, skipped: ["counter"], durationMs: 0 });

  // Matching source -> runs TLA-ts and verifies planted bug
  const checked = await checkMachines(dir, { changed: true, changedFiles: ["src/counter.ts"] });
  expect(checked.status, checked.errors.join("; ")).toBe("ok");
  expect(checked.results).toHaveLength(1);
  expect(checked.results[0].parts[0].states).toBe(3);
  expect(checked.results[0].bugs[0]).toMatchObject({ name: "steps of three", ok: true });

  // Windows-style backslash paths and CRLF line endings work identically outside the repo tree
  writeFileSync(path.join(dir, "src/counter.ts"), "export const add = (n: number) => n + 1;\r\n");
  writeFileSync(
    path.join(dir, "models/counter.tla.ts"),
    [
      'const STEP = "one" as "one" | "two";',
      "let count = 0;",
      "/** Code: `add` */",
      "export const add = () => {",
      '  if (count < 2) count += STEP === "one" ? 1 : 3;',
      "};",
      "export const small = () => count < 3;",
    ].join("\r\n"),
  );
  const winStyle = await checkMachines(dir, {
    changed: true,
    changedFiles: ["src\\counter.ts"],
  });
  expect(winStyle.status, winStyle.errors.join("; ")).toBe("ok");
  expect(winStyle.results[0].drift.status).toBe("ok");
  expect(winStyle.results[0].parts[0].states).toBe(3);

  // Drift detection catches renamed symbol without invoking TLA-ts
  writeFileSync(path.join(dir, "src/counter.ts"), "export const inc = (n: number) => n + 1;\n");
  const drifted = await checkMachines(dir, { targets: ["counter"] });
  expect(drifted.status).toBe("failed");
  expect(drifted.results[0].status).toBe("drifted");
  expect(drifted.results[0].drift.missingSymbols).toEqual(["add"]);

  // Unbounded model times out cleanly via SIGKILL instead of hanging
  writeFileSync(
    path.join(dir, "models/endless.tla.ts"),
    [
      "let list: number[] = [];",
      "export const push = (item: 0 | 1 | 2 | 3) => { list.push(item); };",
      "export const small = () => list.length >= 0;",
    ].join("\n"),
  );
  const timedOut = await checkMachines(dir, {
    targets: ["models/endless.tla.ts"],
    limitMs: 3_000,
  });
  expect(timedOut.status).toBe("failed");
  expect(timedOut.errors[0]).toContain("did not end within 3 s");
});

test("Given concurrencyDiffSignals and prMachineAdvisory, When an ordinary PR vs concurrency PR is inspected, Then ordinary PR is silent and concurrency/modeled PR emits concise advice", () => {
  // Comment-only change scores 0
  expect(
    concurrencyDiffSignals(
      "src/app.ts",
      "export const a = 1;\n",
      "export const a = 1;\n// O_EXCL BEGIN IMMEDIATE\n",
    ).score,
  ).toBe(0);
  // Adding a lock scores 2
  expect(
    concurrencyDiffSignals(
      "src/app.ts",
      "export const a = 1;\n",
      'export const a = 1;\nexport const grab = (f: string) => fs.openSync(f, "wx");\n',
    ),
  ).toMatchObject({ score: 2, families: ["locks"] });

  const dir = tempDir("wk-pr-gate-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(path.join(dir, ".workit"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src/plain.ts"), "export const x = 1;\n");
  writeFileSync(path.join(dir, "src/modeled.ts"), "export const lock = () => 1;\n");
  writeFileSync(
    path.join(dir, MACHINES_MANIFEST_PATH),
    JSON.stringify({
      version: 1,
      machines: [
        { id: "m1", file: "test/m1.tla.ts", sources: ["src/modeled.ts"], invariants: ["ok"] },
      ],
    }),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: base");
  const base = git(dir, "rev-parse", "HEAD");

  // Ordinary PR -> null (100% silent)
  git(dir, "checkout", "-qb", "feat/ordinary");
  writeFileSync(path.join(dir, "src/plain.ts"), "export const x = 2;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "feat: tweak plain");
  expect(prMachineAdvisory(dir, base)).toBeNull();

  // Touching unmodeled concurrency file -> advisory with `workit machine scan`
  writeFileSync(
    path.join(dir, "src/lockfile.ts"),
    'import fs from "node:fs";\nexport const grab = (p: string) => fs.openSync(p, "wx");\n',
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "feat: add lock");
  const unmodeled = prMachineAdvisory(dir, base);
  expect(unmodeled?.unmodeledHotspots).toEqual([
    { file: "src/lockfile.ts", score: 2, families: ["locks"] },
  ]);
  expect(unmodeled?.lines[0]).toContain("workit machine scan src/lockfile.ts");

  // Touching modeled source -> advisory with `workit machine check --changed`
  writeFileSync(path.join(dir, "src/modeled.ts"), "export const lock = () => 2;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "fix: update modeled");
  const modeled = prMachineAdvisory(dir, base);
  expect(modeled?.affectedModels).toEqual([
    { id: "m1", file: "test/m1.tla.ts", matchedFiles: ["src/modeled.ts"] },
  ]);
  expect(modeled?.lines[0]).toContain("workit machine check --changed");

  // Touching only .workit/machines.json names the manifest file (never empty parens)
  git(dir, "checkout", "-qb", "feat/manifest-only", base);
  writeFileSync(
    path.join(dir, MACHINES_MANIFEST_PATH),
    JSON.stringify(
      {
        version: 1,
        machines: [
          { id: "m1", file: "test/m1.tla.ts", sources: ["src/modeled.ts"], invariants: ["ok"] },
        ],
      },
      null,
      2,
    ),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: format machines manifest");
  const manifestOnly = prMachineAdvisory(dir, base);
  expect(manifestOnly?.affectedModels).toEqual([
    { id: "m1", file: "test/m1.tla.ts", matchedFiles: [MACHINES_MANIFEST_PATH] },
  ]);
  expect(manifestOnly?.lines[0]).toContain(`(${MACHINES_MANIFEST_PATH})`);
  expect(manifestOnly?.lines[0]).not.toContain("()");
});

test("Workit's own .workit/machines.json loads cleanly with zero drift on all 4 registered models", () => {
  const loaded = loadMachinesManifest(REPO_ROOT);
  expect(loaded.ok).toBe(true);
  if (!loaded.ok || !loaded.manifest) throw new Error("expected manifest");
  expect(loaded.manifest.machines.map((m) => m.id)).toEqual([
    "worktree-trash",
    "opencode-launch",
    "opencode-continue",
    "deny-spool",
  ]);
  for (const entry of loaded.manifest.machines) {
    expect(checkModelDrift(REPO_ROOT, entry), entry.id).toMatchObject({ status: "ok" });
  }
});
