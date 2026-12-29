import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendHookObserved, appendObserved } from "@/packages/workit-core/src/ledger";
import { recordIssuedSession } from "@/packages/workit-core/src/host-session";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { fixture, replayRunner } from "@/test/shared/helpers/forge-replay";
import { judgingTip } from "@/test/shared/helpers/judging-tip";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

// S13 verbs (design §2.1): `workit ledger …` and the bare `workit handoff`.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: spawnHeavyTimeout(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const featureRepo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-cli-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  writeFileSync(path.join(root, "feature.txt"), "feature\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "feature work");
  return root;
};

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await main(judgingTip(cwd, argv), {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-reviewer", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

test("ledger records decisions, rulings and verdicts and lists them, including via `add` and `show`", async () => {
  const root = featureRepo();
  expect(
    (
      await run(root, [
        "ledger",
        "decision",
        "use",
        "jsonl",
        "--why",
        "atomic",
        "--ref",
        "docs/x.md",
      ])
    ).code,
  ).toBe(0);
  const ruling = await run(root, [
    "ledger",
    "add",
    "ruling",
    "derive seq on read",
    "--why",
    "no lock",
    "--cost-if-wrong",
    "rows reorder",
    "--json",
  ]);
  expect(ruling.code).toBe(0);
  expect(ruling.json().data).toMatchObject({
    type: "ruling",
    what: "derive seq on read",
    why: "no lock",
    costIfWrong: "rows reorder",
    branch: "feature/x",
  });
  // --pr must resolve: unknown → invalid_input; a fetched forge ref → its branch.
  const unknownPr = await run(root, [
    "ledger",
    "verdict",
    "verified",
    "--how",
    "x",
    "--pr",
    "7",
    "--json",
  ]);
  expect(unknownPr.code).toBe(2);
  expect(unknownPr.json().code).toBe("invalid_input");
  git(root, "update-ref", "refs/pull/7/head", git(root, "rev-parse", "feature/x"));
  const mismatch = await run(root, [
    "ledger",
    "verdict",
    "verified",
    "--how",
    "x",
    "--pr",
    "7",
    "--branch",
    "main",
    "--json",
  ]);
  expect(mismatch.code).toBe(2);
  expect(mismatch.json().error).toContain("PR 7 is branch feature/x");
  const verdict = await run(root, [
    "ledger",
    "verdict",
    "tests-verified",
    "--kind",
    "unit",
    "--how",
    "bun test: 12 pass",
    "--evidence",
    "blobs/logs/x.log",
    "--pr",
    "7",
    "--json",
  ]);
  expect(verdict.code).toBe(0);
  expect(verdict.json().data).toMatchObject({
    type: "verdict",
    result: "tests-verified",
    kind: "unit",
    pr: 7,
    observer: "agent_asserted",
    self: false,
    evidenceRefs: ["blobs/logs/x.log"],
  });

  const listed = (await run(root, ["ledger", "show", "--json"])).json().data;
  expect(listed.rows.map((row: { type: string }) => row.type)).toEqual([
    "decision",
    "ruling",
    "verdict",
  ]);
  expect(listed.rows[0].refs).toEqual(["docs/x.md"]);
  const onlyVerdicts = (await run(root, ["ledger", "list", "--type", "verdict", "--json"])).json();
  expect(onlyVerdicts.data.rows).toHaveLength(1);
  const findings = await run(root, ["ledger", "list", "--type", "finding"]);
  expect(findings.stdout).toContain("workit finding list");
  expect(
    (await run(root, ["ledger", "list", "--type", "finding", "--json"])).json().data.note,
  ).toContain("workit finding list");
  const human = await run(root, ["ledger", "list"]);
  expect(human.stdout).toContain(
    "ruling [feature/x]  derive seq on read (why: no lock; cost if wrong: rows reorder)",
  );

  // Read forms: by branch, by PR, and the current branch.
  for (const argv of [
    ["ledger", "verdict", "feature/x", "--json"],
    ["ledger", "check", "--pr", "7", "--json"],
    ["ledger", "check", "--json"],
  ]) {
    const read = await run(root, argv);
    expect(read.code, argv.join(" ")).toBe(0);
    expect(read.json().data).toMatchObject({
      branch: "feature/x",
      current: { basis: "fresh" },
      accepted: { accepted: true },
    });
  }
});

test("ledger check reports carried after a base-only rebase and stale after a content change", async () => {
  const root = featureRepo();
  expect((await run(root, ["ledger", "verdict", "verified", "--how", "drove the CLI"])).code).toBe(
    0,
  );
  git(root, "checkout", "-q", "main");
  writeFileSync(path.join(root, "other.txt"), "other\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "unrelated");
  git(root, "checkout", "-q", "feature/x");
  git(root, "rebase", "-q", "main");
  expect((await run(root, ["ledger", "check", "--json"])).json().data).toMatchObject({
    current: { basis: "carried" },
    accepted: { accepted: true },
  });
  writeFileSync(path.join(root, "feature.ts"), "export const changed = true;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  const stale = await run(root, ["ledger", "check"]);
  expect(stale.code).toBe(0);
  expect(stale.stdout).toContain("current: stale (verified); not accepted (stale)");
});

test("an author session's verdict is blocked (exit 3) unless --self", async () => {
  const root = featureRepo();
  appendObserved(root, {
    type: "commit.recorded",
    session: "s-author",
    actor: { host: "cli", session: "s-author", agentId: null },
    branch: "feature/x",
  });
  const env = { WORKIT_SESSION_ID: "s-author" };
  const refused = await run(root, ["ledger", "verdict", "verified", "--how", "x", "--json"], env);
  expect(refused.code).toBe(3);
  expect(refused.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(refused.json().unblock).toContain("WORKIT_SESSION_ID");
  expect(refused.json().unblock).toContain("--self");
  const self = await run(
    root,
    ["ledger", "verdict", "verified", "--how", "x", "--self", "--json"],
    env,
  );
  expect(self.code).toBe(0);
  expect(self.json().data).toMatchObject({ self: true, actor: { session: "s-author" } });
  const check = await run(root, ["ledger", "check", "--json"]);
  expect(check.json().data.accepted).toMatchObject({ accepted: false });
  // #505: no session to bind is refused, never stored as a (self: no session) row.
  const anonymous = await run(root, ["ledger", "verdict", "verified", "--how", "x", "--json"], {
    WORKIT_SESSION_ID: "",
  });
  expect(anonymous.code).toBe(3);
  expect(anonymous.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(anonymous.json().error).toContain("no_session");
  expect(anonymous.json().unblock).toContain("SubagentStart");
  expect(anonymous.json().unblock).toContain("--self");
});

test("Given no host session in the shell, When a verifier records a verdict without --self or --session (or with --as), Then it is refused naming the missing SubagentStart binding and no row is written (#505)", async () => {
  const root = featureRepo();
  for (const extra of [[], ["--as", "verifier"]]) {
    const refused = await run(
      root,
      ["ledger", "verdict", "verified", "--kind", "unit", "--how", "x", ...extra, "--json"],
      { WORKIT_SESSION_ID: "" },
    );
    expect(refused.code, extra.join(" ")).toBe(3);
    expect(refused.json().error).toContain("no_session");
    expect(refused.json().unblock).toContain("SubagentStart");
    expect(refused.json().unblock).toContain("workit doctor");
  }
  const list = await run(root, ["ledger", "list", "--json"]);
  expect(JSON.stringify(list.json())).not.toContain('"type":"verdict"');
  const self = await run(
    root,
    ["ledger", "verdict", "verified", "--how", "x", "--self", "--json"],
    { WORKIT_SESSION_ID: "" },
  );
  expect(self.code).toBe(0);
  expect(self.json().data).toMatchObject({ self: true });
});

test("Given no passing `workit check test` on the head, When an author records --self, Then it is recorded with a warning (also after a dirty-tree run); after a clean one, without", async () => {
  const root = featureRepo();
  const env = { WORKIT_SESSION_ID: "s-author" };
  const argv = ["ledger", "verdict", "verified", "--how", "x", "--self", "--json"];
  const unchecked = await run(root, argv, env);
  expect(unchecked.code).toBe(0);
  expect(unchecked.json().data).toMatchObject({ self: true });
  expect(unchecked.stderr).toContain("warning: no passing `workit check test` observed on");
  const head = git(root, "rev-parse", "HEAD");
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-author", agentId: null },
    branch: "feature/x",
    head,
    dirty: true,
    name: "test",
    result: "passed",
  });
  const dirtyRun = await run(root, argv, env);
  expect(dirtyRun.stderr).toContain("warning: no passing `workit check test` observed on");
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-author", agentId: null },
    branch: "feature/x",
    head: git(root, "rev-parse", "HEAD"),
    name: "test",
    result: "passed",
  });
  const checked = await run(root, argv, env);
  expect(checked.code).toBe(0);
  expect(checked.stderr).toBe("");
});

test("ledger usage errors exit 2 with an unblock hint", async () => {
  const root = featureRepo();
  for (const argv of [
    ["ledger"],
    ["ledger", "frob"],
    ["ledger", "decision", "what"],
    ["ledger", "ruling", "what", "--why", "w"],
    ["ledger", "verdict", "verified"],
    ["ledger", "verdict", "verified", "--how", "x", "--kind", "vibes"],
    ["ledger", "add", "list"],
    ["ledger", "list", "--last", "0"],
    ["ledger", "list", "--bogus"],
    ["ledger", "check", "--pr", "99"],
  ]) {
    const result = await run(root, [...argv, "--json"]);
    expect(result.code, argv.join(" ")).toBe(2);
    expect(result.json().code, argv.join(" ")).toBe("invalid_input");
  }
});

test("handoff prints a resume brief, and --record makes it the next brief's lastHandoff", async () => {
  const root = featureRepo();
  await run(root, ["ledger", "ruling", "skip GC", "--why", "S15", "--cost-if-wrong", "disk"]);
  const first = await run(root, [
    "handoff",
    "--note",
    "parser half done",
    "--next",
    "finish parser",
    "--record",
    "--json",
  ]);
  expect(first.code).toBe(0);
  const data = first.json().data;
  expect(data).toMatchObject({
    branch: "feature/x",
    subject: "feature work",
    dirty: { dirty: false, files: 0 },
    note: "parser half done",
    next: "finish parser",
    store: { shared: true },
  });
  expect(data.nextCommand).toContain("workit ledger verdict verified --branch feature/x");
  expect(data.rulings).toHaveLength(1);
  expect(typeof data.recorded).toBe("string");

  const second = await run(root, ["handoff"]);
  expect(second.code).toBe(0);
  expect(second.stdout).toContain("branch: feature/x @ ");
  expect(second.stdout).toContain("finish parser (note: parser half done)");
  expect(second.stdout).toContain("gates:  workit ledger verdict verified --branch feature/x");
  expect((await run(root, ["handoff", "--last", "x", "--json"])).code).toBe(2);
});

test("G a handoff whose rulings and recent rows exceed 4 KB, T the printed brief stays within 4 KB, keeps its next step and names a file holding the whole brief", async () => {
  const root = featureRepo();
  for (let index = 0; index < 30; index += 1)
    await run(root, [
      "ledger",
      "ruling",
      `ruling ${index} ${"x".repeat(180)}`,
      "--why",
      "load",
      "--cost-if-wrong",
      "none",
    ]);
  const brief = await run(root, ["handoff", "--last", "30", "--next", "finish the parser"]);
  expect(brief.code).toBe(0);
  expect(Buffer.byteLength(brief.stdout)).toBeLessThanOrEqual(4096);
  expect(brief.stdout).toContain("next:   finish the parser");
  const file = brief.stdout.match(/full brief: (\S+)/u)?.[1];
  expect(file).toBeDefined();
  const full = readFileSync(file!, "utf8");
  expect(full.length).toBeGreaterThan(4096);
  expect(full).toContain("ruling 0 ");
});

test("ledger check names the newest verdict's result, and an ambiguous --pr says so", async () => {
  const root = featureRepo();
  expect((await run(root, ["ledger", "verdict", "failed", "--how", "broke the parser"])).code).toBe(
    0,
  );
  const check = await run(root, ["ledger", "check"]);
  expect(check.stdout).toContain("current: fresh (failed); not accepted (failing_verdict)");
  const tip = git(root, "rev-parse", "feature/x");
  git(root, "branch", "feature/copy", tip);
  git(root, "update-ref", "refs/pull/3/head", tip);
  const ambiguous = await run(root, ["ledger", "check", "--pr", "3", "--json"]);
  expect(ambiguous.code).toBe(2);
  expect(ambiguous.json().error).toContain("ambiguous (feature/copy, feature/x)");
  const human = await run(root, ["handoff"], { WORKIT_SESSION_ID: "" });
  expect(human.stdout).toContain("verdict [feature/x]  failed [review]");
  await run(root, ["ledger", "verdict", "verified", "--how", "x", "--self"], {
    WORKIT_SESSION_ID: "",
  });
  expect((await run(root, ["handoff"])).stdout).toContain("verdict [feature/x] (self)  verified");
});

// ---------------------------------------------------------------------------
// verification integrity (audit 2026-10-07)

const authoredBy = (root: string, session: string) =>
  appendObserved(root, {
    type: "commit.recorded",
    session,
    actor: { host: "cli", session, agentId: null },
    branch: "feature/x",
  });

const claudeLead = { WORKIT_HOST: "claude_code", WORKIT_SESSION_ID: "lead" };

test("Given the author lead on Claude Code, When a verifier subagent names the --session lead:<agent id> its SubagentStart hook issued, Then it is accepted but marked as a --session claim in ledger check, and --session lead is refused", async () => {
  const root = featureRepo();
  authoredBy(root, "lead");
  const token = recordIssuedSession(root, "lead", "lead:a1b2") ?? "";
  const env = claudeLead;
  const same = await run(
    root,
    ["ledger", "verdict", "verified", "--how", "x", "--session", "lead", "--json"],
    env,
  );
  expect(same.code).toBe(3);
  const claimed = await run(
    root,
    [
      "ledger",
      "verdict",
      "verified",
      "--how",
      "x",
      "--session",
      "lead:a1b2",
      "--token",
      token,
      "--json",
    ],
    env,
  );
  expect(claimed.code).toBe(0);
  expect(claimed.json().data).toMatchObject({ sessionSource: "flag", sessionBound: true });
  const check = await run(root, ["ledger", "check"]);
  expect(check.stdout).toContain("accepted; review: verified");
  expect(check.stdout).toContain("session lead:a1b2 named by --session");
  const fromEnv = await run(root, ["ledger", "verdict", "verified", "--how", "y", "--json"], {
    WORKIT_SESSION_ID: "v2",
  });
  expect(fromEnv.json().data).toMatchObject({ sessionSource: "env" });
});

const verdict = (root: string, env: NodeJS.ProcessEnv, ...extra: string[]) =>
  run(root, ["ledger", "verdict", "verified", "--how", "x", ...extra, "--json"], env);

test("Given a Claude Code or Codex lead, When it records a verdict under an id it invented (<lead>-v1, <lead>:v1), Then it is refused as forged, and the unblock never invites naming an id", async () => {
  const root = featureRepo();
  authoredBy(root, "lead");
  const codexLead = { CODEX_THREAD_ID: "lead", WORKIT_SESSION_ID: undefined };
  for (const [env, extra] of [
    [claudeLead, ["--session", "lead-v1"]],
    [claudeLead, ["--session", "lead:v1"]],
    [{ ...claudeLead, WORKIT_SESSION_ID: "lead:v1" }, []],
    [codexLead, ["--session", "lead:v1"]],
    [{ ...codexLead, WORKIT_SESSION_ID: "lead-v1" }, []],
  ] as const) {
    const refused = await verdict(root, env, ...extra);
    expect(refused.code, JSON.stringify([env, extra])).toBe(3);
    expect(refused.json().error).toContain("forged_session");
    expect(refused.json().unblock).not.toContain("<agent id>");
  }
});

test("Given no host session (CI, a plain terminal), When a verdict names a session by --session or by WORKIT_SESSION_ID, Then both are the same declaration and accepted", async () => {
  const root = featureRepo();
  authoredBy(root, "author-1");
  const flag = await verdict(root, { WORKIT_SESSION_ID: "" }, "--session", "ci-verifier");
  expect(flag.code).toBe(0);
  expect(flag.json().data).toMatchObject({ self: false, sessionSource: "flag" });
  const env = await verdict(root, { WORKIT_SESSION_ID: "ci-verifier-2" });
  expect(env.code).toBe(0);
  expect(env.json().data).toMatchObject({ self: false, sessionSource: "env" });
});

test("Given the verifier session each skill documents per host, When it records a verdict on another session's branch, Then it is accepted and independent", async () => {
  const shapes: Array<[string, NodeJS.ProcessEnv, string[], string | null]> = [
    ["claude", claudeLead, ["--session", "lead:a1-verb"], "lead:a1-verb"],
    [
      "codex agent",
      { CODEX_THREAD_ID: "t-lead", WORKIT_SESSION_ID: undefined },
      ["--session", "t-lead:a2"],
      "t-lead:a2",
    ],
    [
      "codex --as",
      { CODEX_THREAD_ID: "t-lead", WORKIT_SESSION_ID: undefined },
      ["--as", "verifier"],
      null,
    ],
    // OpenCode leads: --as derives from the shell's own host session.
    [
      "opencode --as",
      { OPENCODE_SESSION_ID: "ses_lead", WORKIT_SESSION_ID: undefined },
      ["--as", "verifier"],
      null,
    ],
    ["cursor", { WORKIT_SESSION_ID: "lead:verifier-7f3a" }, [], null],
  ];
  for (const [label, env, extra, issued] of shapes) {
    const root = featureRepo();
    authoredBy(root, "implementer-1");
    const token = issued
      ? recordIssuedSession(root, issued.slice(0, issued.lastIndexOf(":")), issued)
      : null;
    const result = await verdict(root, env, ...extra, ...(token ? ["--token", token] : []));
    expect(result.code, label).toBe(0);
    expect(result.json().data.self, label).toBe(false);
  }
});

// CI flake #284: a base64url token began with "-" about once in 64 mints, and
// `--token -…` is a usage error (exit 2). Tokens are hex now, and the
// SubagentStart hook prints `--token=<token>`; the spaced form stays accepted.
test("Given any token a SubagentStart hook mints, When the verifier passes it as `--token <token>`, Then the verdict is accepted", async () => {
  const root = featureRepo();
  authoredBy(root, "implementer-1");
  // One lead per id, so the per-lead bound never prunes a minted token.
  const minted = Array.from({ length: 1024 }, (_, i) => {
    const lead = `lead-mint-${i}`;
    return { lead, token: recordIssuedSession(root, lead, `${lead}:a`) ?? "" };
  });
  expect(minted.filter(({ token }) => token === "")).toEqual([]);
  const pick = minted.find(({ token }) => token.startsWith("-")) ?? minted[0];
  const result = await verdict(
    root,
    { WORKIT_HOST: "claude_code", WORKIT_SESSION_ID: pick.lead },
    "--session",
    `${pick.lead}:a`,
    "--token",
    pick.token,
  );
  expect(result.code, `--token ${pick.token}: ${result.stdout}`).toBe(0);
  expect(result.json().data.self).toBe(false);
});

test("Given --as from an OpenCode shell whose WORKIT_SESSION_ID is hand-minted, Then it is refused: --as is checked by the session it derives from", async () => {
  const root = featureRepo();
  authoredBy(root, "implementer-1");
  for (const env of [
    { OPENCODE_SESSION_ID: "ses_lead", WORKIT_HOST: "opencode", WORKIT_SESSION_ID: "ses_lead-v1" },
  ]) {
    const refused = await verdict(root, env, "--as", "verifier");
    expect(refused.code, env.WORKIT_HOST).toBe(3);
    expect(refused.json().error).toContain("forged_session");
  }
});

test("Given a verdict recorded before its author's commit row, When the author is the same host session in the other form, Then ledger check does not accept it, in both directions", async () => {
  for (const [verifier, author] of [
    ["ses_child", "ses_lead:ses_child"],
    ["ses_lead:ses_child", "ses_child"],
  ]) {
    const root = featureRepo();
    expect((await verdict(root, { WORKIT_SESSION_ID: verifier })).code).toBe(0);
    authoredBy(root, author);
    const check = await run(root, ["ledger", "check"]);
    expect(check.stdout, `${verifier} vs ${author}`).not.toContain("accepted; review: verified");
    expect(check.stdout, `${verifier} vs ${author}`).toContain("author_session");
  }
});

test("Given an author <lead>:<child>, When a plain terminal judges as the bare <child>, Then it is the author", async () => {
  const root = featureRepo();
  authoredBy(root, "ses_lead:ses_child");
  const bare = await verdict(root, { WORKIT_SESSION_ID: "ses_child" });
  expect(bare.code).toBe(3);
  expect(bare.json().error).toContain("author_verdict");
});

test("Given two derived ids that only share a last segment, When one authored, Then the other is not the author; a bare id and its derived form are", async () => {
  const root = featureRepo();
  authoredBy(root, "a:verifier:1234");
  const other = await verdict(root, { WORKIT_SESSION_ID: "b:verifier:1234" });
  expect(other.code).toBe(0);
  expect(other.json().data.self).toBe(false);
  const bare = featureRepo();
  authoredBy(bare, "ses_child");
  const derived = await verdict(bare, { WORKIT_SESSION_ID: "ses_lead:ses_child" });
  expect(derived.code).toBe(3);
  expect(derived.json().error).toContain("author_verdict");
});

test("Given OpenCode, When the lead hand-mints a verifier id, Then it is refused; When the child session's own shell records it under <lead>:<child>, Then it is accepted", async () => {
  const root = featureRepo();
  authoredBy(root, "ses_lead");
  const lead = { WORKIT_HOST: "opencode", OPENCODE_SESSION_ID: "ses_lead" };
  // The F6 pattern: an inline WORKIT_SESSION_ID in the lead's own shell.
  const minted = await verdict(root, { ...lead, WORKIT_SESSION_ID: "ses_lead-v61" });
  expect(minted.code).toBe(3);
  expect(minted.json().error).toContain("forged_session");
  expect(minted.json().unblock).toContain("OpenCode child session");
  // A lead cannot mint a child id either: children prove themselves from their own shell.
  const childClaim = await verdict(
    root,
    { ...lead, WORKIT_SESSION_ID: undefined },
    "--session",
    "ses_lead:ses_child",
  );
  expect(childClaim.code).toBe(3);
  const child = await verdict(root, {
    WORKIT_HOST: "opencode",
    OPENCODE_SESSION_ID: "ses_child",
    WORKIT_SESSION_ID: "ses_lead:ses_child",
  });
  expect(child.code).toBe(0);
  expect(child.json().data).toMatchObject({
    self: false,
    actor: { host: "opencode", session: "ses_lead:ses_child" },
  });
  expect((await run(root, ["ledger", "check"])).stdout).toContain("accepted; review: verified");
});

test("Given an OpenCode child that authored as <lead>:<child>, When it judges under its bare host session, Then it is still the author", async () => {
  const root = featureRepo();
  authoredBy(root, "ses_lead:ses_child");
  const bare = await verdict(root, {
    WORKIT_HOST: "opencode",
    OPENCODE_SESSION_ID: "ses_child",
    WORKIT_SESSION_ID: undefined,
  });
  expect(bare.code).toBe(3);
  expect(bare.json().error).toContain("author_verdict");
});

test("Given a session's own failure on the same code, When it records verified without --supersedes, Then the CLI says the verdict is shadowed and how to replace it", async () => {
  const root = featureRepo();
  const failed = await run(root, ["ledger", "verdict", "failed", "--how", "bug", "--json"]);
  const id = failed.json().data.id as string;
  const verified = await run(root, ["ledger", "verdict", "verified", "--how", "fine"]);
  expect(verified.code).toBe(0);
  expect(verified.stderr).toContain(`your failed verdict ${id} on the same code still stands`);
  expect(verified.stderr).toContain(`--supersedes ${id}`);
});

test("Given a hand-appended ledger row, When `workit ledger verify-integrity` runs, Then it lists the row under unverified_rows, and ledger check warns without blocking", async () => {
  const root = featureRepo();
  expect((await run(root, ["ledger", "verdict", "verified", "--how", "ran it"])).code).toBe(0);
  const clean = await run(root, ["ledger", "verify-integrity", "--json"]);
  expect(clean.code).toBe(0);
  expect(clean.json().data).toMatchObject({ intact: true, unverified_rows: [] });
  const file = path.join(git(root, "rev-parse", "--git-common-dir"), "workit/ledger/ledger.jsonl");
  appendFileSync(
    path.resolve(root, file),
    `${JSON.stringify({ v: 1, id: "hand-1", at: "2030-01-01T00:00:00.000Z", type: "decision", what: "x", branch: "feature/x", actor: {} })}\n`,
  );
  const report = await run(root, ["ledger", "verify-integrity", "--json"]);
  expect(report.code).toBe(0);
  expect(report.json().data).toMatchObject({
    intact: false,
    unverified_rows: [{ id: "hand-1", reason: "unsigned" }],
  });
  expect((await run(root, ["ledger", "verify-integrity"])).stdout).toContain("hand-1");
  const check = await run(root, ["ledger", "check"]);
  expect(check.code).toBe(0);
  expect(check.stdout).toContain("accepted; review: verified");
  expect(check.stdout).toContain("warning: ledger row hand-1");
});

test("Given an untracked probe file, When a verdict is recorded, Then it is accepted and the row lists the file; a tracked edit is still refused", async () => {
  const root = featureRepo();
  writeFileSync(path.join(root, "probe.log"), "scratch\n");
  const recorded = await run(root, [
    "ledger",
    "verdict",
    "verified",
    "--how",
    "ran it",
    "--self",
    "--json",
  ]);
  expect(recorded.code, recorded.stderr + recorded.stdout).toBe(0);
  expect(recorded.json().data).toMatchObject({ untracked: ["probe.log"], untrackedCount: 1 });

  writeFileSync(path.join(root, "feature.txt"), "edited\n");
  const dirty = await run(root, [
    "ledger",
    "verdict",
    "verified",
    "--how",
    "ran it",
    "--self",
    "--json",
  ]);
  expect(dirty.code).toBe(3);
  expect(dirty.json().error).toContain("dirty_worktree");
});

// #509: a verified verdict needs the configured checks on the head.
const packagingRepo = (): string => {
  const root = featureRepo();
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "x", "test:packaging": "y" } }),
  );
  writeFileSync(
    path.join(root, "big.ts"),
    Array.from({ length: 150 }, (_, index) => `export const v${index} = ${index};`).join("\n"),
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "behavior change");
  return root;
};
const checkRow = (
  root: string,
  name: string,
  result: "passed" | "failed",
  extra: Record<string, unknown> = {},
) =>
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-author", agentId: null },
    branch: "feature/x",
    head: git(root, "rev-parse", "HEAD"),
    name,
    result,
    ...extra,
  });
const verified = (root: string) =>
  run(root, ["ledger", "verdict", "verified", "--how", "x", "--json"]);

test("G a red packaging run on the head, T `verified` is refused with exit 3 naming the check", async () => {
  const root = packagingRepo();
  checkRow(root, "test", "passed");
  checkRow(root, "packaging", "failed");
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain('"packaging" is failing');
});

test("G packaging never run, T `verified` is refused with exit 3 naming the exact `workit check packaging` and no row is written", async () => {
  const root = packagingRepo();
  checkRow(root, "test", "passed");
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
  expect(refused.json().error).toContain("packaging");
  expect(refused.json().unblock).toStartWith("workit check packaging on this head");
  const listed = await run(root, ["ledger", "list", "--type", "verdict", "--json"]);
  expect(JSON.stringify(listed.json().data ?? [])).not.toContain('"verified"');
});

test("G neither configured check run, T `tests-verified` is refused naming one `workit check` per missing check", async () => {
  const root = packagingRepo();
  const refused = await run(root, ["ledger", "verdict", "tests-verified", "--how", "x", "--json"]);
  expect(refused.code).toBe(3);
  expect(refused.json().unblock).toStartWith("workit check test; workit check packaging");
});

test("G packaging never run, T a `failed` verdict still records", async () => {
  const root = packagingRepo();
  const result = await run(root, ["ledger", "verdict", "failed", "--how", "x", "--json"]);
  expect(result.code).toBe(0);
});

const rowId = (recorded: ReturnType<typeof checkRow>): string => {
  if (!recorded.ok) throw new Error(recorded.error);
  return String(recorded.value.id);
};

test("G every configured check fresh on the head, T `verified` records without a check warning and names each run it relied on", async () => {
  const root = packagingRepo();
  checkRow(root, "test", "failed", { logDigest: "sha256:old" });
  const tests = rowId(checkRow(root, "test", "passed", { logDigest: "sha256:aa" }));
  const packaging = rowId(checkRow(root, "packaging", "passed", { logDigest: "sha256:bb" }));
  const result = await verified(root);
  expect(result.code).toBe(0);
  expect(result.stderr).not.toContain("configured check");
  expect(result.json().data.checkEvidence).toEqual([
    { name: "test", status: "fresh", via: "local", rowId: tests, logDigest: "sha256:aa" },
    {
      name: "packaging",
      status: "fresh",
      via: "local",
      rowId: packaging,
      logDigest: "sha256:bb",
    },
  ]);
});

// ---------------------------------------------------------------------------
// #1173: a misspelt value names the nearest one; #1184: --pr N asks the remote

test("Given a misspelt verdict, kind or subcommand, Then the answer names the nearest valid one and nothing is recorded", async () => {
  const root = featureRepo();
  for (const [argv, near] of [
    [["verdict", "verifed"], "did you mean verified?"],
    [["verdict", "verifed", "--how", "x"], "did you mean verified?"],
    [["verdict", "rejected", "--how", "x"], "did you mean failed?"],
    [["verdict", "verified", "--how", "x", "--kind", "reveiw"], "did you mean review?"],
    [["verdit", "verified", "--how", "x"], "did you mean verdict?"],
  ] as const) {
    const result = await run(root, ["ledger", ...argv, "--json"]);
    expect(result.code, argv.join(" ")).toBe(2);
    expect(result.json().error, argv.join(" ")).toContain(near);
  }
  expect(
    (await run(root, ["ledger", "list", "--type", "verdict", "--json"])).json().data.rows,
  ).toEqual([]);
});

test("Given a branch whose name is close to a result, When ledger verdict <branch> reads it, Then it is still read as that branch", async () => {
  const root = featureRepo();
  git(root, "branch", "verifed");
  const read = await run(root, ["ledger", "verdict", "verifed", "--json"]);
  expect(read.code, read.stdout).toBe(0);
  expect(read.json().data.branch).toBe("verifed");
});

/** A clone's origin that holds `ref` at the feature tip, which the clone never fetched. */
const withRemote = (root: string, ref: string): string => {
  const bare = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-remote-"));
  dirs.push(bare);
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(root, "remote", "add", "origin", bare);
  const tip = git(root, "rev-parse", "feature/x");
  git(root, "push", "-q", "origin", "main", "feature/x", `${tip}:${ref}`);
  return tip;
};

for (const ref of ["refs/pull/7/head", "refs/merge-requests/7/head"])
  test(`Given a PR head at ${ref} that was never fetched, When a verdict is recorded by number, Then it resolves to the branch and leaves no new ref`, async () => {
    const root = featureRepo();
    const tip = withRemote(root, ref);
    const before = git(root, "for-each-ref");
    const recorded = await run(root, [
      "ledger",
      "verdict",
      "failed",
      "--how",
      "read it",
      "--pr",
      "7",
      "--json",
    ]);
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json().data).toMatchObject({ branch: "feature/x", head: tip, pr: 7 });
    expect(git(root, "for-each-ref")).toBe(before);
  });

/** A reviewer's clone detached at PR 7's head s1; `push` moves the PR to a new s2 behind its back. */
const reviewerClone = () => {
  const root = featureRepo();
  const s1 = withRemote(root, "refs/pull/7/head");
  const origin = git(root, "remote", "get-url", "origin");
  const clone = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-clone-"));
  dirs.push(clone);
  git(clone, "clone", "-q", origin, ".");
  git(clone, "checkout", "-q", "--detach", s1);
  const push = (): string => {
    git(root, "commit", "-q", "--allow-empty", "-m", "pushed meanwhile");
    git(root, "push", "-q", "origin", "HEAD:feature/x", "HEAD:refs/pull/7/head");
    return git(root, "rev-parse", "HEAD");
  };
  const record = (...extra: string[]) =>
    run(clone, ["ledger", "verdict", "verified", "--how", "x", "--pr", "7", ...extra, "--json"]);
  const verdicts = async () =>
    (await run(clone, ["ledger", "list", "--type", "verdict", "--json"])).json().data.rows;
  return { root, clone, s1, push, record, verdicts };
};

for (const row of [false, true])
  test(`Given a checkout at s1 and s2 pushed to the PR meanwhile${row ? ", with a pr row" : ""}, When a verdict is recorded by number, Then it is refused naming both commits, and the command it prints makes the next one bind s2`, async () => {
    const { clone, s1, push, record, verdicts } = reviewerClone();
    if (row)
      appendObserved(clone, {
        type: "pr.created",
        actor: { host: "cli", session: "author", agentId: null },
        branch: "feature/x",
        head: s1,
        pr: 7,
      });
    const s2 = push();
    const before = git(clone, "for-each-ref");
    for (const extra of [[], ["--branch", "feature/x"], ["--head", s1]]) {
      const refused = await record(...extra);
      expect(refused.code, refused.stdout).toBe(3);
      expect(refused.json().error).toContain(s1.slice(0, 12));
      expect(refused.json().error).toContain(`PR 7 is at ${s2.slice(0, 12)} on origin`);
      expect(refused.json().error).toContain("an older commit of it");
      expect(refused.json().unblock).toStartWith(
        "git fetch origin refs/pull/7/head && git switch --detach FETCH_HEAD",
      );
    }
    expect(await verdicts()).toEqual([]);
    expect(git(clone, "for-each-ref")).toBe(before);

    git(clone, "fetch", "-q", "origin", "refs/pull/7/head");
    git(clone, "switch", "-q", "--detach", "FETCH_HEAD");
    const recorded = await record();
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json().data).toMatchObject({ branch: "feature/x", head: s2 });
  });

test("Given a checkout whose HEAD is no commit of the PR, When a verdict is recorded by number, Then it is refused saying how to get the PR, unless --head names the PR's head", async () => {
  const { clone, s1, record, verdicts } = reviewerClone();
  git(clone, "switch", "-q", "main");
  const refused = await record();
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("is no commit of PR 7");
  expect(refused.json().unblock).toContain("git fetch origin refs/pull/7/head");
  expect(await verdicts()).toEqual([]);
  const named = await record("--head", s1);
  expect(named.code, named.stdout).toBe(0);
  expect(named.json().data).toMatchObject({ branch: "feature/x", head: s1 });
});

test("Given a PR that moved, or whose branch is not here, When check, decision or ruling reads it by number, Then no ref moves", async () => {
  const { clone, push } = reviewerClone();
  push();
  const read = async () => {
    const before = git(clone, "for-each-ref");
    const check = await run(clone, ["ledger", "check", "--pr", "7", "--json"]);
    for (const argv of [
      ["decision", "d", "--why", "w"],
      ["ruling", "r", "--why", "w", "--cost-if-wrong", "c"],
    ]) {
      const recorded = await run(clone, ["ledger", ...argv, "--pr", "7", "--json"]);
      expect(recorded.code, recorded.stdout).toBe(0);
      expect(recorded.json().data.branch).toBe("feature/x");
    }
    expect(git(clone, "for-each-ref")).toBe(before);
    return check;
  };
  expect((await read()).json().data.branch).toBe("feature/x");
  git(clone, "update-ref", "-d", "refs/remotes/origin/feature/x");
  const missing = await read();
  expect(missing.json().error).toContain("PR 7 is branch feature/x, which this checkout does not");
  expect(missing.json().unblock).toStartWith(
    "git fetch origin feature/x:refs/remotes/origin/feature/x",
  );
});

test("Given a local branch with another name at the PR's head, When a verdict is recorded by number, Then it is filed under the PR's branch and the gate accepts it", async () => {
  const { clone, push, record } = reviewerClone();
  const s2 = push();
  git(clone, "fetch", "-q", "--refmap=", "origin", "refs/pull/7/head:refs/heads/review/7");
  git(clone, "switch", "-q", "review/7");
  const recorded = await record();
  expect(recorded.code, recorded.stdout).toBe(0);
  expect(recorded.json().data).toMatchObject({
    branch: "feature/x",
    head: s2,
    gate: { accepted: true },
  });
  const check = await run(clone, ["ledger", "check", "--branch", "feature/x", "--json"]);
  expect(check.json().data.accepted.accepted).toBe(true);
});

test("Given a fork's PR, whose branch only the forge knows, When a verdict is recorded by number, Then it is filed under that branch and leaves no ref", async () => {
  const { root, clone, s1, record } = reviewerClone();
  git(root, "push", "-q", "origin", ":feature/x");
  git(clone, "fetch", "-q", "--prune", "origin");
  git(clone, "remote", "set-url", "--push", "origin", "https://github.com/o/r.git");
  const original = forgeDeps.runner;
  forgeDeps.runner = replayRunner({
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/pulls/7": JSON.stringify({ number: 7, head: { ref: "patch-1" } }),
  });
  try {
    const before = git(clone, "for-each-ref");
    const recorded = await record();
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json().data).toMatchObject({ branch: "patch-1", head: s1 });
    expect(git(clone, "for-each-ref")).toBe(before);
  } finally {
    forgeDeps.runner = original;
  }
});

test("Given a local branch of the PR's name at another commit, or a number the remote lacks, When a verdict is recorded by number, Then it is refused and that branch stays", async () => {
  const { clone, record, verdicts } = reviewerClone();
  git(clone, "branch", "feature/x", "main");
  const before = git(clone, "for-each-ref");
  const other = await record();
  expect(other.code).toBe(3);
  expect(other.json().error).toContain("feature/x here is at");
  const missing = await run(clone, [
    "ledger",
    "verdict",
    "failed",
    "--how",
    "x",
    "--pr",
    "8",
    "--json",
  ]);
  expect(missing.code).toBe(2);
  expect(missing.json().error).toContain("origin has no PR 8");
  expect(await verdicts()).toEqual([]);
  expect(git(clone, "for-each-ref")).toBe(before);
});

test("Given person.seen rows, When ledger list runs, Then they are left out and do not use up --last, unless --type asks for them", async () => {
  const root = featureRepo();
  await run(root, ["ledger", "decision", "keep it", "--why", "because"]);
  for (const session of ["s-1", "s-2"])
    appendHookObserved(root, {
      type: "person.seen",
      actor: { host: "opencode", session, agentId: null },
    });
  const types = async (...args: string[]) =>
    (await run(root, ["ledger", "list", ...args, "--json"]))
      .json()
      .data.rows.map((row: { type: string }) => row.type);
  expect(await types("--last", "1")).toEqual(["decision"]);
  expect(await types("--type", "person.seen")).toEqual(["person.seen", "person.seen"]);
});
