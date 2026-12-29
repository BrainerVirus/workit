import { describe, expect, test } from "bun:test";
import {
  logTail,
  asksForSecret,
  redactProse,
  redactText,
  shortBody,
  talksOfSecret,
} from "@/packages/workit-core/src/forge/redact";
import {
  babysitAction,
  blockersOf,
  nextAction,
  pollDelay,
  prReadiness,
  waitVerdict,
  type PrStatusDoc,
} from "@/packages/workit-core/src/forge/report";
import { useForgeHarness } from "./shared";

useForgeHarness();

describe("S10 redaction and verdicts", () => {
  // Every reviewer example; secrets are assembled at runtime so no literal
  // token-shaped string sits in the repository.
  const a = (n: number, c = "a") => c.repeat(n);
  // Prefixes are joined at runtime so secret scanners see no token literal.
  const GL_PAT = ["gl", "pat-"].join("");
  const REDACTION_CASES: Array<[string, string, string]> = [
    ["ghp", `token ghp_${a(36)}`, `ghp_${a(36)}`],
    [
      "ghs in url",
      `https://x-access-token:ghs_${a(36, "B")}@github.com/o/r.git`,
      `ghs_${a(36, "B")}`,
    ],
    ["github_pat", `github_pat_11ABCDEFG0${a(70, "x")}`, a(70, "x")],
    ["glpat", `${GL_PAT}abcdEFGH1234ijkl5678`, "abcdEFGH1234ijkl5678"],
    ["glrt", `glrt-t1_${a(20, "Z")}`, a(20, "Z")],
    ["gldt", `gldt-${a(20, "q")}`, a(20, "q")],
    [
      "CI_JOB_TOKEN glcbt",
      `CI_JOB_TOKEN=${["gl", "cbt-"].join("")}64_abcdefghijklmnopqrstu`,
      "abcdefghijklmnopqrstu",
    ],
    ["youtrack perm:", `perm:${"am9l"}.${a(8, "Y")}.${a(24, "k")}`, a(24, "k")],
    ["youtrack perm-", `use perm-${a(12, "Q")}=.${a(6, "N")}.${a(24, "z")} now`, a(24, "z")],
    ["sonar user", `${["squ", ""].join("_")}${a(40, "0")}`, a(40, "0")],
    ["sonar project", `${["sqp", ""].join("_")}${a(40, "1")}`, a(40, "1")],
    ["hugging face", `${["hf", ""].join("_")}${a(34, "H")}`, a(34, "H")],
    ["pypi", `${["pypi", ""].join("-")}AgEIcHlwaS5vcmc${a(60, "x")}`, a(60, "x")],
    ["digitalocean", `${["dop", "v1", ""].join("_")}${a(64, "d")}`, a(64, "d")],
    ["sendgrid", `${["SG", a(22, "s"), a(43, "g")].join(".")}`, a(43, "g")],
    ["aws id", `AKIA${"IOSFODNN7EXAMPLE"}`, "IOSFODNN7EXAMPLE"],
    [
      "aws secret env",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "wJalrXUtnFEMI",
    ],
    [
      "aws secret yaml",
      "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "wJalrXUtnFEMI",
    ],
    ["GH_TOKEN env", `GH_TOKEN=${a(5, "deadbeef")}`, "deadbeefdeadbeef"],
    ["NPM_TOKEN env", "NPM_TOKEN=abcdef0123456789abcdef", "abcdef0123456789abcdef"],
    ["DB_PASSWORD env", "DB_PASSWORD=hunter2hunter2", "hunter2hunter2"],
    ["MY_API_KEY env", "MY_API_KEY=abcdef0123456789", "abcdef0123456789"],
    ["DJANGO_SECRET_KEY env", "DJANGO_SECRET_KEY=abcdef0123456789xyz", "abcdef0123456789xyz"],
    ["json access_token", '{"access_token": "abcdefghijklmnop1234"}', "abcdefghijklmnop1234"],
    ["json password", '"password":"s3cr3tpassw0rd"', "s3cr3tpassw0rd"],
    [
      "jwt",
      `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${"dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"}`,
      "dozjgNryP4J3",
    ],
    ["url user-only token", `https://ghp_${a(36, "c")}@github.com/o/r`, a(36, "c")],
    [
      "url oauth2",
      `https://oauth2:${GL_PAT}abcdefghijklmnopqrst@gitlab.com/g/p.git`,
      "abcdefghijklmnopqrst",
    ],
    ["url password with %40", "https://user:p%40ss@host/x", "p%40ss"],
    ["url password with colon", "postgres://admin:pa:ss@db:5432/x", "pa:ss"],
    ["basic auth header", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["x-api-key header", "X-Api-Key: 0123456789abcdef0123", "0123456789abcdef0123"],
    ["PRIVATE-TOKEN header", "PRIVATE-TOKEN: abcdefghijklmnop", "abcdefghijklmnop"],
    ["curl -u", "curl -u admin:SuperSecret123 https://x", "SuperSecret123"],
    [
      "base64 blob",
      "echo dXNlcjpnaHBfYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh | base64 -d",
      "dXNlcjpnaHBf",
    ],
    ["slack webhook", `https://hooks.slack.com/services/T000/B000/${a(24, "X")}`, a(24, "X")],
    ["google api key", `AIza${"SyA-1234567890abcdefghijklmnopqrstu"}`, "SyA-1234567890"],
    ["stripe live", `sk_live_${a(24)}`, a(24)],
    [
      "azure AccountKey",
      "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abc123def456ghi789==;",
      "abc123def456ghi789",
    ],
    [
      "private key",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXk",
    ],
    [
      "truncated private key",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz",
      "MIIEowIBAAKCAQEAxyz",
    ],
    ["ansi-split token", `ghp_\u001b[0m${a(36)}`, a(36)],
    ["bearer", `Authorization: Bearer ${a(4, "abcdef")}`, a(4, "abcdef")],
    ["quoted value with spaces", 'password: "correct horse battery"', "correct horse"],
    ["netrc", "machine api.github.com login bot password s3cr3tv4lue", "s3cr3tv4lue"],
    ["netrc multiline", "login bot\npassword multiline_secret", "multiline_secret"],
    [
      "azure sas sig",
      "https://a.blob.core.windows.net/c/f?sv=2022-11-02&sig=AbCdEf%2Bgh%3D&se=2026",
      "AbCdEf",
    ],
    ["sshpass -p", "sshpass -p hunter22 ssh host", "hunter22"],
    ["mysql -p", "mysql -u root -pSuperSecret db", "SuperSecret"],
    ["twilio key", `${["S", "K"].join("")}${a(32, "a")}`, a(32, "a")],
    ["linear api key", `${["lin", "api", ""].join("_")}${a(36, "k")}`, a(36, "k")],
    ["atlassian token", `${["ATA", "TT"].join("")}3x${a(28, "m")}`, a(28, "m")],
    ["telegram bot token", `7492816350:${["A", "A"].join("")}${a(35, "t")}`, a(35, "t")],
    [
      "telegram bot url",
      `https://api.telegram.org/bot7492816350:${["A", "A"].join("")}${a(35, "u")}/getMe`,
      a(35, "u"),
    ],
  ];
  // Every documented GitLab token prefix (prefixes joined at runtime).
  // Every prefix in GitLab's token table (docs.gitlab.com/security/tokens/#token-prefixes).
  for (const prefix of [
    "glptt",
    "glft",
    "gloas",
    "glsoat",
    "glrtr",
    "glimt",
    "glagent",
    "glwt",
    "glffct",
  ])
    REDACTION_CASES.push([prefix, `${[prefix, "-"].join("")}${a(24, "k")}`, a(24, "k")]);
  REDACTION_CASES.push([
    "gitlab session cookie",
    `curl -b ${["_gitlab", "_session="].join("")}${a(32, "f")} https://gitlab.example.com`,
    a(32, "f"),
  ]);
  for (const [label, input, secret] of REDACTION_CASES)
    test(`redacts ${label}`, () => {
      const out = redactText(input);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED");
    });

  test("Given CI log words that start with gl and a dash, When redacted, Then they survive while real GitLab tokens do not", () => {
    const log = [
      "running global-setup-teardown-hook for suite",
      "loaded glob-pattern-matcher-for-workspaces",
      "glyph-rendering-benchmark-results ok",
    ].join("\n");
    expect(redactText(log)).toBe(log);
    expect(logTail(log, 10).join("\n")).toContain("global-setup-teardown-hook");
    const token = `${GL_PAT}${a(20, "Q")}`;
    expect(redactText(`global-setup-teardown-hook ${token}`)).toBe(
      "global-setup-teardown-hook [REDACTED]",
    );
    // Shorter than any GitLab token body (20+): a word, not a secret.
    const word = `${["glrt", "-"].join("")}runner-registration`;
    expect(redactText(`step ${word} done`)).toBe(`step ${word} done`);
  });

  test("ordinary log text, shas and prose survive redaction", () => {
    for (const keep of [
      "token validation failed for user",
      "Author: reviewer",
      "HEAD is now at 209cdeb890ea6b264f50fa34ef6f160549b7dd8b fix(core): x",
      "error: expect(received).toEqual(expected)",
      "(fail) Given three processes each making 40 writes",
      "password reset email sent",
      "mysql -u root -p db",
      "section_start:1700000000:prepare_executor_long_section_name_for_gitlab_ci_job",
    ])
      expect(redactText(keep)).toBe(keep);
  });

  // #933: patterns that rescanned a long run from every position were
  // quadratic (a 40 KB `--a-a-…` took 12 s, 200 KB minutes). The runner's
  // limit bounds it: linear runs take ~10 ms.
  test.each([
    ["a hyphen run", "--" + "a-".repeat(100_000)],
    ["a secret-word run", "--" + "token-".repeat(34_000)],
    ["mysql on one line", "mysql ".repeat(34_000)],
    ["unterminated OSC escapes", "\u001b]".repeat(100_000)],
  ])(
    "Given a 200 KB adversarial string (%s), When redacted, Then it comes back unchanged in linear time",
    (_, text) => {
      expect(redactText(text)).toBe(text);
    },
  );

  test("Given a 5 MB ordinary log, When redacted, Then it comes back unchanged in linear time", () => {
    const line =
      "2026-01-01T00:00:00Z (pass) Given a step, Then src/a/b.ts:12 --title x DB_HOST=db at 209cdeb890ea6b264f50fa34ef6f160549b7dd8b\n";
    const log = line.repeat(Math.ceil(5_000_000 / line.length));
    expect(redactText(log)).toBe(log);
  });

  // #930: the value after a secret-named long flag, either spelling.
  test.each([
    ["--password hunter2secret", "--password [REDACTED]"],
    ["--secret=x", "--secret=[REDACTED]"],
    ["--API-KEY x", "--API-KEY [REDACTED]"],
    ["--api_key=x", "--api_key=[REDACTED]"],
    ["--client-secret x", "--client-secret [REDACTED]"],
    ["--auth x", "--auth [REDACTED]"],
    ["--db-passwd x", "--db-passwd [REDACTED]"],
    ["--pwd=x", "--pwd=[REDACTED]"],
    ["--credentials x", "--credentials [REDACTED]"],
    ["--private-key x", "--private-key [REDACTED]"],
    ["--access_key x", "--access_key [REDACTED]"],
    ["--token x", "--token [REDACTED]"],
    ['--password "correct horse"', '--password "[REDACTED]"'],
    ["--password='a b'", "--password='[REDACTED]'"],
  ])("Given `pr create %s`, Then the flag stays and its value is masked", (flag, expected) => {
    expect(redactText(`workit pr create ${flag} --json`)).toBe(
      `workit pr create ${expected} --json`,
    );
  });

  // An Authorization value keeps its scheme and loses its credential.
  test.each([
    ["curl --authorization Bearer abc123 x", "curl --authorization Bearer [REDACTED] x"],
    ["curl --auth=Basic xyz x", "curl --auth=Basic [REDACTED] x"],
    ["curl --authorization 'Token abc def'", "curl --authorization '[REDACTED]'"],
    ["curl --authorization abc123 x", "curl --authorization [REDACTED] x"],
    ['curl -H "Authorization: Bearer abc" x', 'curl -H "Authorization: Bearer [REDACTED]" x'],
    ["curl --header=Authorization:Basic xyz x", "curl --header=Authorization:Basic [REDACTED] x"],
    ["x --password basic hunter2 --json", "x --password [REDACTED] --json"],
  ])("Given %j, Then the credential is masked", (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  // A quote with no closing quote on its line masks the rest of that line.
  test.each([
    ["x --password 'unbalanced value", "x --password '[REDACTED]"],
    ['x --password "unbalanced value\nnext line', 'x --password "[REDACTED]\nnext line'],
    ['x --password "it\'s mine" --json', 'x --password "[REDACTED]" --json'],
    ['x --secret="a b --json', 'x --secret="[REDACTED]'],
  ])("Given %j, Then the secret is masked", (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    "--body some text",
    "--title x",
    "--branch y",
    "--author me",
    "--tokens 5",
    "--authority x",
    "--token --json",
    "-p x",
  ])("Given `pr create %s`, Then nothing changes", (flags) => {
    expect(redactText(`workit pr create ${flags}`)).toBe(`workit pr create ${flags}`);
  });

  test("a private key split across log lines is gone from the tail; secrets in comments too", () => {
    const keylog = [
      "start",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAxyz",
      "MIIEowIBAAKCAQEAabc",
      "-----END RSA PRIVATE KEY-----",
      "done",
    ].join("\n");
    expect(logTail(keylog, 4).join("\n")).not.toMatch(/MIIEow/u);
    expect(shortBody(`use token ghp_${a(36, "z")} please`)).toBe("use token [REDACTED] please");
  });

  test("a bare carriage return keeps what the terminal finally showed", () => {
    expect(logTail("10%\r50%\r100% done\nerror: x\r\n", 5)).toEqual(["100% done", "error: x"]);
  });

  test("the log view leads with the region around the first real error, then the end", () => {
    const log = [
      ...Array.from({ length: 30 }, (_, i) => `(pass) case ${i} handles a failed reservation`),
      "setup line",
      "src/a.test.ts:",
      "error: expect(received).toBe(expected)",
      "Expected: 0",
      "Received: 1",
      ...Array.from({ length: 50 }, (_, i) => `noise ${i}`),
      " 1 fail",
      "##[error]Process completed with exit code 1.",
      "Post job cleanup.",
    ].join("\n");
    const view = logTail(log, 12);
    expect(view.length).toBeLessThanOrEqual(12);
    expect(view.slice(0, 3)).toEqual([
      "(pass) case 29 handles a failed reservation",
      "setup line",
      "src/a.test.ts:",
    ]);
    expect(view).toContain("error: expect(received).toBe(expected)");
    expect(view).toContain("…");
    expect(view.at(-1)).toBe("##[error]Process completed with exit code 1.");
    expect(view).not.toContain("Post job cleanup.");
  });

  test("comment bodies are capped at 300 chars and flattened", () => {
    expect(shortBody("x".repeat(400))).toHaveLength(300);
    expect(shortBody("line one\n\n  line two")).toBe("line one line two");
  });

  test("next follows the pstack priority: conflicts > rebase > threads > CI", () => {
    const failed = { state: "failed", reason: "checks_failing" } as const;
    const ready = { state: "ready", head: "abc", reason: "passing" } as const;
    const base = {
      forge: "github" as const,
      state: "open" as const,
      draft: false,
      conflicts: false,
      rebaseRequired: false,
      mergeable: "yes" as const,
      mergeState: "clean",
      inMergeQueue: false,
      reviewDecision: null,
      threads: 0,
    };
    expect(
      nextAction({
        ...base,
        conflicts: true,
        rebaseRequired: true,
        threads: 2,
        ci: failed,
      }),
    ).toBe("RESOLVE_CONFLICTS");
    expect(
      nextAction({
        ...base,
        rebaseRequired: true,
        threads: 2,
        ci: failed,
      }),
    ).toBe("REBASE");
    expect(nextAction({ ...base, threads: 1, ci: failed })).toBe("RESOLVE_THREADS");
    expect(nextAction({ ...base, ci: failed })).toBe("FIX_CI");
    expect(
      blockersOf({ ...base, ci: { state: "waiting", reason: "checks_not_registered" } }),
    ).toEqual([{ next: "WAITING_CI", reason: "checks_not_registered" }]);
    expect(nextAction({ ...base, ci: { ...ready, reason: "no_ci" } })).toBe("READY");
    expect(
      nextAction({
        ...base,
        state: "merged",
        conflicts: true,
        ci: failed,
      }),
    ).toBe("MERGED");
    expect(nextAction({ ...base, state: "closed", ci: ready })).toBe("CLOSED");
    const green = { ...base, ci: ready };
    expect(
      nextAction({
        ...green,
        reviewDecision: "changes_requested",
        draft: true,
      }),
    ).toBe("ADDRESS_REVIEW");
    expect(nextAction({ ...green, reviewDecision: "review_required" })).toBe("REVIEW");
    expect(nextAction({ ...green, draft: true })).toBe("MARK_READY");
    expect(nextAction({ ...green, inMergeQueue: true })).toBe("IN_MERGE_QUEUE");
    expect(nextAction({ ...green, mergeState: "blocked" })).toBe("NOT_MERGEABLE");
    expect(nextAction({ ...green, mergeable: "unknown" })).toBe("NOT_MERGEABLE");
    expect(nextAction({ ...green, mergeState: "unstable" })).toBe("READY");
    const gl = { ...green, forge: "gitlab" as const };
    expect(nextAction({ ...gl, mergeState: "mergeable" })).toBe("READY");
    expect(nextAction({ ...gl, mergeState: "not_approved" })).toBe("REVIEW");
    expect(nextAction({ ...gl, mergeState: "discussions_not_resolved" })).toBe("RESOLVE_THREADS");
    expect(nextAction({ ...gl, mergeState: "draft_status" })).toBe("MARK_READY");
    expect(nextAction({ ...gl, mergeState: "jira_association_missing" })).toBe("NOT_MERGEABLE");
  });

  test("prReadiness: a forge that holds the merge for CI runs CI; one still running is pending; the gate counts only gating checks", () => {
    const checks = (
      state: PrStatusDoc["checks"]["state"],
      extra: Partial<PrStatusDoc["checks"]> = {},
    ): PrStatusDoc["checks"] => ({
      state,
      failing: [],
      pending: [],
      passing: state === "passing" ? 1 : 0,
      missingRequired: [],
      ciConfigured: state !== "none",
      ciReason: null,
      ...extra,
    });
    const head = { sha: "abc123" };
    // GitLab "pipelines must succeed" with no job on the head: CI runs, nothing registered.
    expect(prReadiness({ checks: checks("none"), mergeState: "ci_must_pass", head })).toEqual({
      state: "waiting",
      reason: "checks_not_registered",
    });
    expect(prReadiness({ checks: checks("none"), mergeState: "clean", head })).toEqual({
      state: "ready",
      head: "abc123",
      reason: "no_ci",
    });
    expect(
      prReadiness({ checks: checks("passing"), mergeState: "ci_still_running", head }),
    ).toEqual({ state: "waiting", reason: "checks_pending" });
    // An optional check still running holds the wait (#440), not the merge gate.
    const optional = checks("passing", { pending: ["slow"] });
    expect(prReadiness({ checks: optional, mergeState: "clean", head }).state).toBe("ready");
    expect(
      prReadiness({ checks: optional, mergeState: "clean", head }, { anyPending: true }),
    ).toEqual({ state: "waiting", reason: "checks_pending" });
  });

  test("babysit maps next to one step; only a forge-required update rewrites the branch", () => {
    expect(babysitAction("MERGED", "merged", false)).toBe("merged");
    expect(babysitAction("CLOSED", "closed", false)).toBeNull();
    expect(babysitAction("RESOLVE_CONFLICTS", "conflicts", false)).toBe("update-branch");
    expect(babysitAction("REBASE", "behind_base_required", false)).toBe("update-branch");
    expect(babysitAction("RESOLVE_THREADS", "unresolved_threads", true)).toBe("address-threads");
    expect(babysitAction("ADDRESS_REVIEW", "changes_requested", false)).toBe("address-threads");
    expect(babysitAction("FIX_CI", "checks_failing", true)).toBe("fix-ci");
    expect(babysitAction("WAITING_CI", "checks_pending", false)).toBe("wait");
    // CI is done but the forge is still deciding: not a `ci wait` (it would return at once).
    expect(babysitAction("IN_MERGE_QUEUE", "in_merge_queue", false)).toBe("wait-forge");
    expect(babysitAction("NOT_MERGEABLE", "mergeability_unknown", false)).toBe("wait-forge");
    // A draft is marked ready even when a pending review sorts ahead of MARK_READY.
    expect(babysitAction("MARK_READY", "draft", true)).toBe("mark-ready");
    expect(babysitAction("REVIEW", "review_required", true)).toBe("mark-ready");
    // Nothing left for the agent: a human approval or a forge rule decides.
    expect(babysitAction("REVIEW", "review_required", false)).toBe("ready");
    expect(babysitAction("NOT_MERGEABLE", "merge_state_blocked", false)).toBe("ready");
    expect(babysitAction("READY", null, false)).toBe("ready");
  });

  test("ci wait verdicts and the deterministic backoff", () => {
    const doc = (checks: PrStatusDoc["checks"]["state"], extra: Partial<PrStatusDoc> = {}) =>
      ({
        state: "open",
        conflicts: false,
        base: "main",
        head: { branch: "b", sha: "abc123", localSha: null, pushed: null },
        mergeState: "clean",
        checks: {
          state: checks,
          failing: [],
          pending: [],
          passing: checks === "passing" ? 1 : 0,
          missingRequired: [],
          ciConfigured: checks !== "none",
        },
        ...extra,
      }) as PrStatusDoc;
    expect(waitVerdict(doc("passing"), { elapsedMs: 0 })).toEqual({
      state: "ready",
      reason: "passing",
    });
    // Every gating check skipped and nothing passed (#1050): checksState reads it pending,
    // and with no check running CI has not reported a pass.
    const skipped = doc("pending", { checks: { ...doc("pending").checks, ciConfigured: true } });
    expect(waitVerdict(skipped, { elapsedMs: 6 * 3_600_000 })).toEqual({
      state: "waiting",
      reason: "checks_not_registered",
    });
    expect(waitVerdict(doc("failing"), { elapsedMs: 0 }).state).toBe("failed");
    // Fail-fast is pinned: a failing gating check ends the wait with others still running.
    expect(
      waitVerdict(
        doc("failing", {
          checks: { ...doc("failing").checks, pending: ["slow"] },
        }),
        {
          elapsedMs: 0,
        },
      ).state,
    ).toBe("failed");
    // Gating checks pass while another check runs (#440): keep waiting.
    expect(
      waitVerdict(
        doc("passing", {
          checks: { ...doc("passing").checks, pending: ["slow"] },
        }),
        {
          elapsedMs: 0,
        },
      ),
    ).toEqual({ state: "waiting", reason: "checks_pending" });
    // No checks registered yet inside the grace: keep waiting.
    expect(waitVerdict(doc("none"), { elapsedMs: 5_000 }).state).toBe("waiting");
    expect(waitVerdict(doc("pending"), { elapsedMs: 0 }).state).toBe("waiting");
    expect(waitVerdict(doc("passing"), { head: "def", elapsedMs: 0 })).toEqual({
      state: "waiting",
      reason: "head_mismatch",
    });
    expect(waitVerdict(doc("none"), { elapsedMs: 0 }).reason).toBe("no_checks_yet");
    expect(waitVerdict(doc("none"), { elapsedMs: 130_000 })).toEqual({
      state: "ready",
      reason: "no_ci",
    });
    expect(waitVerdict(doc("none", { conflicts: true }), { elapsedMs: 0 }).state).toBe("blocked");
    expect(waitVerdict(doc("passing", { state: "closed" }), { elapsedMs: 0 })).toMatchObject({
      state: "blocked",
      reason: "pr_closed",
    });
    expect(waitVerdict(doc("passing", { state: "merged" }), { elapsedMs: 0 }).state).toBe(
      "blocked",
    );
    expect([0, 1, 2, 3, 4, 5].map((poll) => pollDelay(30_000, poll))).toEqual([
      30_000, 45_000, 67_500, 101_250, 120_000, 120_000,
    ]);
  });
});

describe("talksOfSecret", () => {
  test("Given talk of a password, a key or a pin in three languages, Then it says so", () => {
    for (const text of [
      "the password is: gatito",
      "la contraseña es: gatito",
      "pass gatito",
      "senha: gatito",
      "clave gatito",
      "my pin is gatito",
      "the PIN of the door",
      "my token abcd",
      "a chave é abc",
      "my pasword is gatito",
      "contrasenia nueva",
      "p4ssword gatito",
      "pass word gatito",
      "the code is 482913",
      "482 913 is the otp",
      "mi código es 4829",
      "admin / hunter2x",
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
      "1. legal 2. winner 3. thank 4. year 5. wave 6. sausage 7. worth 8. useful 9. legal 10. winner 11. thank 12. yellow",
    ])
      expect(talksOfSecret(text), text).toBe(true);
  });

  test("Given ordinary work, Then it does not", () => {
    for (const text of [
      "make the tests pass now",
      "pass it on to the next step",
      "the retry that passes",
      "pin the version of react",
      "add a shortcut key for save",
      "count the tokens",
      "follow $PWD after a cd",
      "the passport form is broken",
      "the code of the exporter is slow, clean it up",
      "error code 404 on the login page",
      "open admin/settings and move the save button to the right side",
      "clean up the dashboard and move the filters above the table, then run the linter and push",
    ])
      expect(talksOfSecret(text), text).toBe(false);
  });
});

describe("asksForSecret", () => {
  test("Given an answer that asks for one, Then the reply may be it; other questions are none", () => {
    for (const text of [
      "Done.\n\nWhat is the password?",
      "Please enter the verification code we sent.",
      "¿Cuál es la contraseña?",
      "Which API key should I use?",
    ])
      expect(asksForSecret(text), text).toBe(true);
    for (const text of [
      "Should I commit the code?",
      "The tests pass. Anything else?",
      "I rotated the password.",
    ])
      expect(asksForSecret(text), text).toBe(false);
  });
});

/** What `redactProse` made of these before "API key: per user or per team?" went free (c2080910a). Five of them show their word now: SHOWN in redact-prose.test.ts. */
const MASKED_BEFORE: readonly (readonly [string, string])[] = [
  ["Should I set DB_PASSWORD=sunshine in prod?", "Should I set DB_PASSWORD=[REDACTED] in prod?"],
  ["client_secret=qwertyuiop?", "client_secret=[REDACTED]"],
  [":_authToken=abcdefghijklmnop ok?", ":_authToken=[REDACTED] ok?"],
  ["token=word", "token=[REDACTED]"],
  ["secret: word", "secret: [REDACTED]"],
  ["Authorization: word", "Authorization: [REDACTED]"],
  ["cookie: word", "cookie: [REDACTED]"],
  ["Cookie: session or basic?", "Cookie: [REDACTED] or basic?"],
  ["Set-Cookie: word", "Set-Cookie: [REDACTED]"],
  ["X-Api-Key: word", "X-Api-Key: [REDACTED]"],
  ["PRIVATE-TOKEN: word", "PRIVATE-TOKEN: [REDACTED]"],
  ["AccountKey=word", "AccountKey=[REDACTED]"],
  ["access_token: word", "access_token: [REDACTED]"],
  ["access_token=word or none?", "access_token=[REDACTED] or none?"],
  ["api_key: per user or per team?", "api_key: [REDACTED] user or per team?"],
  ["api_key=word", "api_key=[REDACTED]"],
  ["apikey: word", "apikey: [REDACTED]"],
  ["api-key: word", "api-key: [REDACTED]"],
  ["private_key: word", "private_key: [REDACTED]"],
  ["signature=word", "signature=[REDACTED]"],
  ["credentials: word", "credentials: [REDACTED]"],
  ["credential=word", "credential=[REDACTED]"],
  ["aws.secret: word", "aws.secret: [REDACTED]"],
  ["my-token: word", "my-token: [REDACTED]"],
  ["token: word", "token: [REDACTED]"],
  ["Token: word", "Token: [REDACTED]"],
  ["token:word", "token:[REDACTED]"],
  ["token = word", "token [REDACTED] [REDACTED]"],
  ["token: sunshine in prod?", "token: [REDACTED] in prod?"],
  ["Should I set token: sunshine in prod?", "Should I set token: [REDACTED] in prod?"],
  ["Is token: sunshine, or not?", "Is token: [REDACTED], or not?"],
  ["Token: sunshine, or not?", "Token: [REDACTED], or not?"],
  ["secret=word", "secret=[REDACTED]"],
  ["secret: per user or per team?", "secret: [REDACTED] user or per team?"],
  ["Secret: one or two?", "Secret: [REDACTED] or two?"],
  ["password=word", "password=[REDACTED]"],
  ["password: word", "password: [REDACTED]"],
  ["password: per user or per team?", "password: [REDACTED]"],
  ["Password = zebra lamp river", "Password [REDACTED] [REDACTED]"],
  ["passwd: word", "passwd: [REDACTED]"],
  ["passwd=word?", "passwd=[REDACTED]"],
  ["pwd=word", "pwd=[REDACTED]"],
  ["pwd: word in prod?", "pwd: [REDACTED] in prod?"],
  ["passphrase: zebra lamp", "passphrase: [REDACTED]"],
  ["contraseña: zebra", "contraseña: [REDACTED]"],
  ["contraseña = zebra?", "contraseña [REDACTED] [REDACTED]"],
  ["¿contraseña: zebra o lince?", "¿contraseña: [REDACTED]"],
  ["clave: zebra", "clave: [REDACTED]"],
  ["clave: una o dos?", "clave: [REDACTED]"],
  ["senha: gatinho", "senha: [REDACTED]"],
  ["senha = gatinho ou nada?", "senha [REDACTED] [REDACTED]"],
  ["the password is hunter", "the password is [REDACTED]"],
  ["the secret is zebra", "the secret is [REDACTED]"],
  ["my pin is zebra", "my pin is [REDACTED]"],
  ["la clave es zebra", "la clave es [REDACTED]"],
  ["a senha é zebra", "a senha é [REDACTED]"],
  ["use token abcdef here", "use token [REDACTED] here"],
  ["Should I use token abcdef?", "Should I use token [REDACTED]"],
  ["use the key abcdef", "use the key [REDACTED]"],
  ["type my pin zebra", "type my pin [REDACTED]"],
  ["--token word", "--token [REDACTED]"],
  ["--password word?", "--password [REDACTED]"],
  ["--client-secret=word", "--client-secret=[REDACTED]"],
  ["Authorization: Bearer word", "Authorization: Bearer [REDACTED]"],
  ["authorization=basic word", "authorization=basic [REDACTED]"],
  ["token: Bearer word", "token: Bearer [REDACTED]"],
  ["the token Bearer word", "the token [REDACTED] word"],
  ['{"token": "word"}', '{"token": "[REDACTED]"}'],
  ['{"password": "word or two?"}', '{"password": [REDACTED]'],
  ["'api_key': 'word'", "'api_key': '[REDACTED]'"],
  ['password: "correct horse"', "password: [REDACTED]"],
  ["the pin 4821", "the pin [REDACTED]"],
  ["key ab12cd34ef", "key [REDACTED]"],
  ["token ab12cd34ef ok?", "token [REDACTED] ok?"],
  ["log in with admin / Hunter2! there", "log in with admin / [REDACTED] there"],
  ["the password for the lab is ana/hunter", "the password for the lab is [REDACTED]"],
  ["https://ana:word@x.test/a", "https://[REDACTED]@x.test/a"],
  ["curl -u ana:word x.test", "curl -u [REDACTED] x.test"],
];

describe("redactProse", () => {
  test.each(MASKED_BEFORE)(
    "Given %j, Then nothing shows that was masked before",
    (text, before) => {
      const shown = new Set(before.split(/\s+/u));
      const now = redactProse(text);
      expect(now).toContain("[REDACTED]");
      expect(now.split(/\s+/u).filter((word) => word !== "=" && !shown.has(word))).toEqual([]);
    },
  );

  test("Given an ordinary word after 'key', 'token' or 'pin', or a choice after a colon, Then it stays", () => {
    for (const text of [
      "API key: per user or per team?",
      "Token: per user or per team?",
      "Which API key format do you want?",
      "Key: composite or single?",
      "PIN: four digits or six?",
      "OTP: by mail or by app?",
      "is the token zebra",
      "Pin the version of React?",
      "The API key page needs a title",
      "The key handler ignores repeats",
    ])
      expect(redactProse(text)).toBe(text);
  });

  test("Given what looks like a value behind the same words, Then it is masked, in a question too", () => {
    for (const text of [
      "API key: ab12cd34ef",
      "Is the token ab12cd34ef still valid?",
      "Should I use the password Hunter2x?",
      "the pin is 4821",
      "api_key: gatito",
    ])
      expect(redactProse(text), text).toContain("[REDACTED]");
  });

  test("Given a colon after 'is', or another word for a password, Then the value is masked", () => {
    for (const text of [
      "the password is: gatito azul",
      "la contraseña es: gatito",
      "wifi pass: gatito",
      "the passcode is gatito",
      "pw: gatito",
    ])
      expect(redactProse(text), text).not.toContain("gatito");
    expect(redactProse("fix(core): pass an explicit PATH key to the a/b spawn")).toContain("a/b");
  });

  test("Given an agent's sentence with an address, a code in a link or a secret word's value, Then it is masked", () => {
    for (const [text, secret] of [
      ["ask ana.b+c@mail.example.com first", "ana.b"],
      ["https://x.test/cb?code=ab12&page=2", "ab12"],
      ["https://x.test/cb#zx81zx81zx81zx81zz", "zx81"],
      ["https://x.test/r/3f2504e0-4f89-11d3-9a0c-0305e82c3301", "3f2504e0"],
      ["the password is hunter", "hunter"],
      ["use token abcdef here", "abcdef"],
      ["log in with admin / Hunter2! there", "Hunter2"],
      ["the password: correct horse battery staple", "horse battery staple"],
      ["Passphrase = zebra lamp river", "lamp river"],
      ["contraseña: caballo azul grande", "azul grande"],
      ["the lab password ana/hunter works", "hunter"],
      ["the password for the lab is ana/hunter", "hunter"],
      ["la contraseña de prueba es ana/zebra", "zebra"],
    ])
      expect(redactProse(text), text).not.toContain(secret);
  });

  test("Given a sentence that only speaks about one, or a plain link, Then it stays as it is", () => {
    for (const text of [
      "Change the lab password today?",
      "Change the password for the lab, then restart",
      "Reset the password on server2",
      "The password page is in docs/setup.md",
      "Is the token expired?",
      "Open https://x.test/docs/setup?page=2&tab=install#first-steps",
      "Look at https://x.test/o/r/commit/3f2504e04f8911d39a0c0305e82c33013f2504e0",
      "Merge https://x.test/o/r/pull/12?",
      "Release 2.4.0 once docs/a1.md is in?",
    ])
      expect(redactProse(text)).toBe(text);
  });
});
