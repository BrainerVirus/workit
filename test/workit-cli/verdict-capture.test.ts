// #1051: a live `verified` verdict by a non-author carries recorded proof: a
// capture file stored with it (blobs/captures) or a passing check run on the
// head cited with --evidence. Unit and tests-verified verdicts stay on check
// evidence alone.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { CAPTURE_MAX_BYTES, pruneCaptures } from "@/packages/workit-core/src/checks";
import { readBlob } from "@/packages/workit-core/src/core/blob-store";
import { appendObserved, readLedger, storeRoot } from "@/packages/workit-core/src/ledger";
import { openStoreDb } from "@/packages/workit-core/src/store/clone-db/schema";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const temp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const featureRepo = (): string => {
  const root = temp("wk-verdict-capture-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "1\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  writeFileSync(path.join(root, "feature.txt"), "feature\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "feature work");
  return root;
};

const run = async (cwd: string, argv: string[]) => {
  let stdout = "";
  const code = await main(judgingTip(cwd, ["ledger", "verdict", ...argv, "--json"]), {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-reviewer" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  return { code, json: JSON.parse(stdout) };
};

const verdicts = (root: string) => {
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === "verdict");
};

const checkRun = (
  root: string,
  result: "passed" | "failed",
  head = git(root, "rev-parse", "HEAD"),
) => {
  const recorded = appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-author", agentId: null },
    branch: "feature/x",
    head,
    name: "test",
    result,
  });
  if (!recorded.ok) throw new Error(recorded.error);
  return String(recorded.value.id);
};

test("Given a non-author verifier, When it records `verified --kind live` with no capture and no on-head evidence ref, Then it is refused capture_missing naming --capture and --evidence", async () => {
  const root = featureRepo();
  const refused = await run(root, ["verified", "--kind", "live", "--how", "drove it"]);
  expect(refused.code).toBe(3);
  expect(refused.json.error).toStartWith("capture_missing:");
  expect(refused.json.unblock).toContain("--capture <file>");
  expect(refused.json.unblock).toContain("--evidence <the evidence id workit check printed>");
  expect(verdicts(root)).toEqual([]);
});

test("Given --evidence naming a failed run, or a passing run on an older head, When the live verdict is recorded, Then it is still refused capture_missing", async () => {
  const root = featureRepo();
  const failed = checkRun(root, "failed");
  const old = checkRun(root, "passed", git(root, "rev-parse", "main"));
  for (const ref of [failed, old]) {
    const refused = await run(root, [
      "verified",
      "--kind",
      "live",
      "--how",
      "x",
      "--evidence",
      ref,
    ]);
    expect(refused.code).toBe(3);
    expect(refused.json.error).toMatch(/capture_missing|head_moved/u);
  }
  expect(verdicts(root)).toEqual([]);
});

test("Given --capture shot.png --capture http.txt, When the live verdict is recorded, Then both files are stored under blobs/captures by digest and listed on the row", async () => {
  const root = featureRepo();
  const scratch = temp("wk-captures-");
  const shot = path.join(scratch, "shot.png");
  const http = path.join(scratch, "http.txt");
  writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]));
  writeFileSync(http, 'GET /health\nHTTP/1.1 200 OK\n\n{"ok":true}\n');
  const recorded = await run(root, [
    "verified",
    "--kind",
    "live",
    "--how",
    "drove it",
    "--capture",
    shot,
    "--capture",
    http,
  ]);
  expect(recorded.code).toBe(0);
  const captures = recorded.json.data.captures as {
    digest: string;
    ref: string;
    name: string;
    bytes: number;
  }[];
  expect(captures.map((item) => [item.name, item.bytes])).toEqual([
    ["shot.png", 7],
    ["http.txt", readFileSync(http).length],
  ]);
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  for (const [item, source] of [
    [captures[0], shot],
    [captures[1], http],
  ] as const) {
    expect(item.ref).toBe(
      `blobs/captures/${item.digest.slice("sha256:".length)}${path.extname(source)}`,
    );
    expect(readFileSync(path.join(store.value.root, item.ref))).toEqual(readFileSync(source));
  }
  expect(verdicts(root).at(-1)?.captures).toEqual(captures);
});

test("Given --capture in the CLI, When the live verdict is recorded, Then store.db holds the capture once and a read by digest returns its bytes without the file", async () => {
  const root = featureRepo();
  const shot = path.join(temp("wk-captures-"), "shot.png");
  writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0xfe]));
  let capture: { digest: string; ref: string } | undefined;
  for (const _ of [1, 2]) {
    const recorded = await run(root, [
      "verified",
      "--kind",
      "live",
      "--how",
      "x",
      "--capture",
      shot,
    ]);
    expect(recorded.code).toBe(0);
    capture = recorded.json.data.captures[0];
  }
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  if (!capture) throw new Error("no capture on the row");
  const db = openStoreDb(store.value.root);
  try {
    expect(db.db.all("SELECT size FROM blob")).toEqual([{ size: 7 }]);
  } finally {
    db.close();
  }
  rmSync(path.join(store.value.root, capture.ref));
  expect(readBlob(store.value.root, capture.digest)).toEqual(readFileSync(shot));
});

test("Given a text capture holding a token, When it is stored, Then the stored copy is redacted", async () => {
  const root = featureRepo();
  const http = path.join(temp("wk-captures-"), "http.txt");
  writeFileSync(http, "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n");
  const recorded = await run(root, ["verified", "--kind", "live", "--how", "x", "--capture", http]);
  expect(recorded.code).toBe(0);
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  const stored = readFileSync(
    path.join(store.value.root, recorded.json.data.captures[0].ref),
    "utf8",
  );
  expect(stored).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
});

test("Given a capture over the size cap, or one that does not exist, When the live verdict is recorded, Then it is refused and no row is written", async () => {
  const root = featureRepo();
  const big = path.join(temp("wk-captures-"), "big.log");
  writeFileSync(big, Buffer.alloc(CAPTURE_MAX_BYTES + 1, 0x61));
  const tooLarge = await run(root, ["verified", "--kind", "live", "--how", "x", "--capture", big]);
  expect(tooLarge.code).not.toBe(0);
  expect(tooLarge.json.error).toStartWith("capture_too_large:");
  const missing = await run(root, [
    "verified",
    "--kind",
    "live",
    "--how",
    "x",
    "--capture",
    path.join(root, "nope.png"),
  ]);
  expect(missing.code).not.toBe(0);
  expect(missing.json.error).toContain("no such file");
  expect(verdicts(root)).toEqual([]);
});

test("Given --evidence <passing check row on the head>, When the live verdict is recorded, Then it is accepted without a capture", async () => {
  const root = featureRepo();
  const passed = checkRun(root, "passed");
  const recorded = await run(root, [
    "verified",
    "--kind",
    "live",
    "--how",
    "x",
    "--evidence",
    passed,
  ]);
  expect(recorded.code).toBe(0);
  expect(recorded.json.data.evidenceRefs).toEqual([passed]);
  expect(recorded.json.data.captures).toBeUndefined();
});

test("Given tests-verified or kind unit, When recorded with check evidence only, Then nothing new is required", async () => {
  const root = featureRepo();
  expect((await run(root, ["tests-verified", "--kind", "unit", "--how", "x"])).code).toBe(0);
  expect((await run(root, ["verified", "--kind", "unit", "--how", "x"])).code).toBe(0);
  // failed and blocked never need a capture either, nor a --self verdict.
  expect((await run(root, ["failed", "--kind", "live", "--how", "x"])).code).toBe(0);
  expect((await run(root, ["verified", "--kind", "live", "--how", "x", "--self"])).code).toBe(0);
});

test("Given captures older than the retention, When gc prunes captures, Then they are removed and newer ones kept", () => {
  const root = temp("wk-capture-gc-");
  const dir = path.join(root, "blobs", "captures");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "old.png"), "old");
  writeFileSync(path.join(dir, "new.png"), "new");
  const now = Date.now();
  const old = new Date(now - 40 * 86_400_000);
  utimesSync(path.join(dir, "old.png"), old, old);
  expect(pruneCaptures(root, { now })).toMatchObject({ removed: 1, kept: 1 });
  expect(existsSync(path.join(dir, "old.png"))).toBe(false);
  expect(existsSync(path.join(dir, "new.png"))).toBe(true);
});

test("Given the verifier agent file and verify-app skill, When read, Then they show how to attach a capture to a live verdict", () => {
  const repoRoot = path.resolve(import.meta.dir, "../..");
  for (const file of [
    "packages/workit-claude-code/agents/verifier.md",
    "packages/workit-core/skills/workit-verify-app/SKILL.md",
  ]) {
    const text = readFileSync(path.join(repoRoot, file), "utf8").replaceAll(/\s+/gu, " ");
    expect(text, file).toMatch(/`[^`]*--kind live --capture [^`]*`/u);
    expect(text, file).toContain("--evidence <evidence id>");
    expect(text, file).toContain("capture_missing");
  }
});

test("Given a passing `workit check` on the head, When its printed evidence id is passed to --evidence on a live verdict, Then it is accepted and cites the check's ledger row", async () => {
  const root = featureRepo();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_SESSION_ID: "s-author",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: temp("wk-capture-state-"),
    WORKIT_LEASE: "",
  };
  for (const key of ["CLAUDECODE", "OPENCODE", "OPENCODE_SESSION_ID"]) delete env[key];
  let printed = "";
  const checked = await main(["check", "--name", "smoke", "--", "true"], {
    cwd: root,
    env,
    stdout: (text) => void (printed += text),
    stderr: (text) => void (printed += text),
  });
  expect(checked, printed).toBe(0);
  const evidenceId = /evidence ([0-9a-f-]{36}) on task/u.exec(printed)?.[1];
  expect(evidenceId, printed).toBeDefined();
  const recorded = await run(root, [
    "verified",
    "--kind",
    "live",
    "--how",
    "ran the smoke check",
    "--evidence",
    evidenceId ?? "",
  ]);
  expect(recorded.code, JSON.stringify(recorded.json)).toBe(0);
  const row = verdicts(root)
    .map((item) => item.evidenceRefs)
    .at(-1);
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  const smoke = ledger.value.rows.findLast(
    (item) => item.type === "check" && item.name === "smoke",
  );
  expect(row).toEqual([smoke?.id]);
});
