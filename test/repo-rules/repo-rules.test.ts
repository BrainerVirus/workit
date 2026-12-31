import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/scripts/repo-rules/check.mts";

// Each rule runs through the real lint plugin on the snippet of the past
// mistake it was written from (the code as it was before the cited fix), and
// stays quiet on the fixed shape.

type Case = { rule: string; file: string; line: number; source: string };

const CITED: Case[] = [
  {
    rule: "spawn-timeout",
    file: "packages/workit-core/src/core/pr-create.ts",
    line: 3,
    // ef49c5ed^ (#644): repoRoot() before `...LOCAL` bounded it.
    source: `import { spawnSync } from "node:child_process";
export function repoRoot(cwd: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : cwd;
}
`,
  },
  {
    rule: "test-spawn-timeout",
    file: "test/workit-core/release-versions.test.ts",
    line: 3,
    // The publish dry run before it was bounded: npm view retried a closed port.
    source: `import { spawnSync } from "node:child_process";
export const publishDryRun = (cwd: string) =>
  spawnSync("bun", ["publish-changed-packages.ts", ""], { cwd, encoding: "utf8" });
`,
  },
  {
    rule: "spawn-env-path",
    file: "packages/workit-core/src/core/pr-env.ts",
    line: 2,
    // c8b30bd4^: prCreate's gh env.
    source: `export function ghEnv(token: string): NodeJS.ProcessEnv {
  return { ...process.env, GH_TOKEN: token };
}
`,
  },
  {
    rule: "no-wall-clock-assert",
    file: "test/workit-core/revision-retry.test.ts",
    line: 6,
    // 7c78623e^ (#176): the retry-cap test bounded by runner wall time.
    source: `import { expect, test } from "bun:test";
test("retries stop at the cap", async () => {
  const begin = performance.now();
  await Promise.resolve();
  const elapsed = performance.now() - begin;
  expect(elapsed).toBeLessThan(2_000);
});
`,
  },
  {
    rule: "no-fixed-date-clock",
    file: "test/workit-core/lease-wake.test.ts",
    line: 3,
    // a31a5616 (#764): the lease-wake fake clock, before #785.
    source: `import type { Clock } from "@/packages/workit-core/src/core/resources";
export const fakeClock = (): Clock => {
  let now = Date.parse("2026-11-07T18:00:00Z");
  return { now: () => now, sleep: async (ms) => void (now += ms) };
};
`,
  },
  {
    rule: "exit-after-flush",
    file: "packages/workit-cli/src/main.ts",
    line: 3,
    // fab43755^ (#535): the CLI entry point.
    source: `declare const main: (argv: string[], env: object, options: object) => Promise<number>;
if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), {}, { diagnostics: true }));
}
`,
  },
  {
    rule: "sqlite-text-column",
    file: "packages/workit-core/src/store/index-db/schema.ts",
    line: 4,
    // #1047 step 0: a later migration copying a transcript title into index.db.
    source: `export const MIGRATIONS: readonly string[] = [
  \`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE sessions (id INTEGER PRIMARY KEY, native_id TEXT NOT NULL, model TEXT);\`,
  "ALTER TABLE sessions ADD COLUMN title TEXT",
];
`,
  },
  {
    rule: "test-own-state",
    file: "test/workit-core/hooks/confine-shapes.test.ts",
    line: 6,
    // 2cc5e9bc (#787): its beforeAll, relying on the bunfig preload alone.
    source: `import { beforeAll } from "bun:test";
import { main } from "@/packages/workit-cli/src/main";
declare const cli: (cwd: string, argv: string[]) => Promise<{ path: string }>;
declare const lead: string;
beforeAll(async () => {
  await cli(lead, ["fanout", "worktree", "create", "a", "--json"]);
  void main;
});
`,
  },
  {
    rule: "test-on-its-system",
    file: "test/workit-cli/upgrade-login-path.test.ts",
    line: 3,
    // #1555: no Windows job runs test/workit-cli, so it had never run.
    source: `import { expect, test } from "bun:test";
declare const loginPath: (env: object) => string[] | null;
test.skipIf(process.platform !== "win32")("On Windows the real PATH answers", () => {
  expect(loginPath(process.env)).not.toBeNull();
});
`,
  },
];

const FIXED: Record<string, string> = {
  "packages/workit-core/src/core/pr-create-fixed.ts": `import { spawnSync } from "node:child_process";
const LOCAL = { encoding: "utf8" as const, timeout: 20_000 };
export const a = spawnSync("git", ["rev-parse"], { cwd: "/", ...LOCAL });
export const b = spawnSync("git", ["rev-parse"], { cwd: "/", timeout: 1_000 });
`,
  "packages/workit-core/src/core/pr-env-fixed.ts": `export const env = (token: string) => ({ ...process.env, PATH: process.env.PATH ?? "", GH_TOKEN: token });
`,
  "test/workit-core/revision-retry-fixed.test.ts": `import { expect, test } from "bun:test";
test("retries stop at the cap", () => {
  const attempts = 8;
  expect(attempts).toBeLessThan(9);
});
`,
  "test/workit-core/lease-wake-fixed.test.ts": `const NOW = Date.parse("2026-11-07T18:00:00Z");
export const fakeClock = () => {
  let now = Date.now();
  return { now: () => now, base: NOW };
};
`,
  "packages/workit-cli/src/main-fixed.ts": `declare const flushStreams: () => Promise<void>;
export async function run(code: number) {
  await flushStreams();
  process.exit(code);
}
`,
  "packages/workit-core/src/store/workit-db/schema-fixed.ts": `export const MIGRATIONS = [
  \`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE events (id INTEGER PRIMARY KEY, verb INTEGER NOT NULL CHECK (verb IN (1, 2)),
     note BLOB, repo_hash INTEGER) STRICT;\`,
  "ALTER TABLE events ADD COLUMN duration_ms INTEGER",
];
`,
  "test/workit-core/hooks/confine-shapes-fixed.test.ts": `import "@/test/shared/state-isolation";
declare const cli: (cwd: string, argv: string[]) => Promise<unknown>;
export const make = () => cli("/", ["fanout", "worktree", "create", "a"]);
`,
  "test/workit-core/release-versions-fixed.test.ts": `import { spawnSync } from "node:child_process";
export const publishDryRun = (cwd: string) =>
  spawnSync("bun", ["publish-changed-packages.ts", ""], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
`,
};

let root = "";
const write = (file: string, source: string | Uint8Array) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), source);
};
const run = (...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(["--root", root, ...args], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const baselineFile = () => path.join(root, "scripts/repo-rules/baseline.json");
const readBaseline = () => JSON.parse(readFileSync(baselineFile(), "utf8")) as unknown;
const setBaseline = (baseline: object) =>
  write("scripts/repo-rules/baseline.json", JSON.stringify(baseline));

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "wk-repo-rules-"));
  for (const entry of CITED) write(entry.file, entry.source);
  for (const [file, source] of Object.entries(FIXED)) write(file, source);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("Given each cited past mistake and an empty baseline, When the repo rules run, Then each rule fails at its file:line and names the fix", () => {
  setBaseline({});
  const { code, err } = run();
  expect(code).toBe(1);
  const lines = err.split("\n");
  for (const entry of CITED) {
    const hit = lines.find((line) => line.startsWith(`${entry.file}:${entry.line}:`));
    expect(hit, `${entry.rule} on ${entry.file}:${entry.line}`).toContain(`workit/${entry.rule}: `);
    expect(hit).toContain(" Fix: ");
  }
  expect(err).toContain("repo rules: 9 new hits.");
  // The TEXT column off the allow-list is named; the allowed ones stay quiet.
  expect(err).toContain("TEXT column sessions.title is not on this file's allow-list");
  expect(err).not.toContain("sessions.native_id");
  expect(err).not.toContain("meta.key");
});

test("Given migrations whose text columns hide in ANY, no type, template expressions, consts or `+` joins, When the repo rules run, Then sqlite-text-column names each column once; meta's columns pass only on a table named meta", () => {
  // #1061: the rule only saw one literal holding the whole statement.
  const file = "packages/workit-core/src/store/workit-db/schema-gaps.ts";
  write(
    file,
    `const TABLE = "runs";
const NOTE = "note TEXT";
const PROMPT_TYPE = "TEXT" as const;
export const MIGRATIONS = [
  \`CREATE TABLE \${TABLE} (id INTEGER PRIMARY KEY, payload ANY, \${NOTE}) STRICT\`,
  "ALTER TABLE runs " + "ADD COLUMN title TEXT",
  \`ALTER TABLE \${TABLE} ADD COLUMN prompt \${PROMPT_TYPE}\`,
  "CREATE TABLE extra (id INTEGER PRIMARY KEY, raw, kind INTEGER NOT NULL)",
  "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  \`CREATE TABLE \${TABLE}_copy (id INTEGER PRIMARY KEY, body \${String(1)})\`,
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  \`CREATE TABLE again (note TEXT)\`,
  \`CREATE TABLE again (note TEXT)\`,
];
`,
  );
  try {
    setBaseline({});
    const { code, err } = run();
    expect(code).toBe(1);
    const hits = err
      .split("\n")
      .filter((line) => line.startsWith(`${file}:`))
      .map((line) => /workit\/sqlite-text-column: (\S+ column \S+)/u.exec(line)?.[1]);
    expect(hits).toHaveLength(9);
    expect(new Set(hits)).toEqual(
      new Set([
        "ANY column runs.payload",
        "TEXT column again.note",
        "TEXT column runs.note",
        "TEXT column runs.prompt",
        "TEXT column runs.title",
        "TEXT column settings.key",
        "TEXT column settings.value",
        "untyped column extra.raw",
        "unread-type column runs_copy.body",
      ]),
    );
  } finally {
    rmSync(path.join(root, file));
  }
});

test("Given the fixed shapes and files outside a rule's paths, When the repo rules run, Then none of them is reported", () => {
  setBaseline({});
  const { err } = run();
  for (const file of Object.keys(FIXED)) expect(err).not.toContain(`${file}:`);
});

test("Given a baseline that holds every hit, When the repo rules run, Then they pass", () => {
  setBaseline(Object.fromEntries(CITED.map((entry) => [entry.rule, { [entry.file]: 1 }])));
  expect(run()).toEqual({ code: 0, out: "", err: "" });
});

test("Given a file with one hit more than its baseline count, When the repo rules run, Then they fail naming the file's hits and the allowance", () => {
  const exit = CITED.find((entry) => entry.rule === "exit-after-flush");
  write(
    "packages/workit-cli/src/main.ts",
    `${exit?.source ?? ""}export const again = () => process.exit(1);\n`,
  );
  try {
    setBaseline(Object.fromEntries(CITED.map((entry) => [entry.rule, { [entry.file]: 1 }])));
    const { code, err } = run();
    expect(code).toBe(1);
    expect(err).toContain("packages/workit-cli/src/main.ts:5:28 workit/exit-after-flush: ");
    expect(err).toContain(
      "packages/workit-cli/src/main.ts has 2 workit/exit-after-flush hits; the baseline allows 1: fix the new one",
    );
    expect(err).toContain("repo rules: 1 new hit.");
  } finally {
    write("packages/workit-cli/src/main.ts", exit?.source ?? "");
  }
});

test("Given a baselined hit that was fixed, When the repo rules run, Then they pass and ask to shrink the baseline, and --write shrinks it", () => {
  const full = Object.fromEntries(CITED.map((entry) => [entry.rule, { [entry.file]: 1 }]));
  setBaseline({
    ...full,
    "spawn-timeout": { "packages/workit-core/src/core/pr-create.ts": 1, "packages/gone.ts": 2 },
    "retired-rule": { "packages/workit-core/src/core/pr-create.ts": 1 },
  });
  const report = run();
  expect(report.code).toBe(0);
  expect(report.out).toContain("workit/spawn-timeout packages/gone.ts: 2 -> 0");
  expect(report.out).toContain(
    "workit/retired-rule packages/workit-core/src/core/pr-create.ts: 1 -> 0",
  );
  expect(report.out).toContain("run: bun run lint:rules --write");

  const shrunk = run("--write");
  expect(shrunk.code).toBe(0);
  expect(shrunk.out).toBe("repo rules: baseline 12 -> 9 hits");
  expect(readBaseline()).toEqual({
    "exit-after-flush": { "packages/workit-cli/src/main.ts": 1 },
    "no-fixed-date-clock": { "test/workit-core/lease-wake.test.ts": 1 },
    "no-wall-clock-assert": { "test/workit-core/revision-retry.test.ts": 1 },
    "spawn-env-path": { "packages/workit-core/src/core/pr-env.ts": 1 },
    "spawn-timeout": { "packages/workit-core/src/core/pr-create.ts": 1 },
    "sqlite-text-column": { "packages/workit-core/src/store/index-db/schema.ts": 1 },
    "test-on-its-system": { "test/workit-cli/upgrade-login-path.test.ts": 1 },
    "test-own-state": { "test/workit-core/hooks/confine-shapes.test.ts": 1 },
    "test-spawn-timeout": { "test/workit-core/release-versions.test.ts": 1 },
  });
});

test("Given new hits, When --write runs, Then the baseline never grows and the run still fails", () => {
  setBaseline({});
  const { code } = run("--write");
  expect(code).toBe(1);
  expect(readBaseline()).toEqual({});
});

test("Given a newly added rule, When --grandfather names it, Then only that rule's current hits are seeded", () => {
  setBaseline({});
  const seeded = run("--grandfather", "spawn-env-path");
  expect(seeded.code).toBe(1);
  expect(readBaseline()).toEqual({
    "spawn-env-path": { "packages/workit-core/src/core/pr-env.ts": 1 },
  });
  expect(run("--grandfather", "no-such-rule").code).toBe(2);
});

// The private names are joined from fragments so the repo itself never spells them.
const ORG = ["Eng", "houseGlobal"].join("");
const ALIAS = ["github", "-work.com"].join("");
const REPO = ["ui", "-kit"].join("");
const AUTHOR = ["Cris", "thofer ", "Pin", "cetti"].join("");

test("Given a private work name in a Markdown or JSON file, When the repo rules run, Then they fail at its line naming the neutral value, and the author credit stays allowed", () => {
  const files = {
    "docs/guides/remote.md": `# Remotes\n\nAn alias such as \`git@${ALIAS}:${ORG}/${REPO}.git\`.\n`,
    "test/behavior/cases/grant.json": `{ "argv": ["workspace", "set", "${REPO.toUpperCase()}"] }\n`,
    LICENSE: `MIT License\n\nCopyright (c) 2026 ${AUTHOR}\n`,
    "docs/credits.md": `Written by ${AUTHOR}.\n`,
  };
  for (const [file, source] of Object.entries(files)) write(file, source);
  try {
    setBaseline(Object.fromEntries(CITED.map((entry) => [entry.rule, { [entry.file]: 1 }])));
    const { code, err } = run();
    expect(code).toBe(1);
    const hits = err.split("\n").filter((line) => line.includes("workit/private-names: "));
    expect(hits.map((line) => line.split(" ")[0])).toEqual([
      "docs/credits.md:1:12",
      "docs/credits.md:1:23",
      "docs/guides/remote.md:3:23",
      "docs/guides/remote.md:3:39",
      "docs/guides/remote.md:3:54",
      "test/behavior/cases/grant.json:1:33",
    ]);
    expect(err).toContain("Fix: use the neutral sample value acme.");
    expect(err).toContain("Fix: use the neutral sample value work-gh.");
    expect(err).toContain("Fix: use the neutral sample value widgets.");
    expect(err).not.toContain("LICENSE:");
    expect(err).toContain("repo rules: 6 new hits.");
  } finally {
    for (const file of Object.keys(files)) rmSync(path.join(root, file));
  }
});

const SISTER = ["Six", "bell"].join("");
const ascii = (text: string) => Buffer.from(text, "latin1");
const utf16be = (text: string) => Buffer.from(text, "utf16le").swap16();

test("Given a private work name in a path, a binary, UTF-16 text or text followed by NULs, When the repo rules run, Then each is reported: a path at line 0, an undecodable file at its byte offset", () => {
  const files: Record<string, string | Uint8Array> = {
    [`docs/${REPO}-notes.md`]: "clean\n",
    [`docs/${SISTER}/readme.md`]: "clean\n",
    "assets/blob.bin": Buffer.concat([Buffer.from([0xff, 0x00, 0x01]), ascii(`x ${ALIAS}`)]),
    "docs/le.txt": Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`host ${ORG}`, "utf16le"),
    ]),
    "docs/be.txt": Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      utf16be(`repo ${REPO.toUpperCase()}`),
    ]),
    "docs/padded.txt": Buffer.concat([ascii(`see ${REPO}\n`), Buffer.alloc(32)]),
  };
  for (const [file, source] of Object.entries(files)) write(file, source);
  try {
    setBaseline(Object.fromEntries(CITED.map((entry) => [entry.rule, { [entry.file]: 1 }])));
    const { code, err } = run();
    expect(code).toBe(1);
    const hits = err.split("\n").filter((line) => line.includes("workit/private-names: "));
    expect(hits.map((line) => line.split(" ")[0])).toEqual([
      "assets/blob.bin@5",
      "docs/be.txt@12",
      "docs/le.txt@12",
      "docs/padded.txt:1:5",
      `docs/${SISTER}/readme.md:0:0`,
      `docs/${REPO}-notes.md:0:0`,
    ]);
    expect(hits[1]).toContain("as UTF-16 BE");
    expect(hits[2]).toContain("as UTF-16 LE");
    expect(hits[4]).toContain("in its path");
    expect(hits[5]).toContain("Fix: use the neutral sample value widgets.");
    expect(err).toContain("repo rules: 6 new hits.");
  } finally {
    for (const file of Object.keys(files)) rmSync(path.join(root, file));
    rmSync(path.join(root, "docs", SISTER), { recursive: true });
  }
});
