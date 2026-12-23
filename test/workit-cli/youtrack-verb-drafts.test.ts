// Drafts shown in full (#864): a `workit youtrack` write that needs the
// user's yes prints the whole text and its hash (never only the file's path),
// a revision prints the diff from the text printed last plus the new text,
// and the yes binds to the whole text. Show, then post (#1196): a text no
// `--show` printed is refused before any ask. A recording ytrack stub on PATH, a
// temp state dir: never a real ytrack, YouTrack or home.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { subcommandHelp } from "@/packages/workit-cli/src/help";
import type { Io } from "@/packages/workit-cli/src/output";
import { VERBS } from "@/packages/workit-cli/src/verbs/registry";
import { run, type YouTrackDeps } from "@/packages/workit-cli/src/verbs/youtrack";
import {
  approvalHash,
  readApprovalRequest,
  recordApprovalGrant,
  renderApprovalRequest,
} from "@/packages/workit-core/src/approvals/store";
import { youTrackAsk } from "@/packages/workit-core/src/approvals/youtrack-ask";

const STUB = `#!/bin/sh
case "$1 $2" in
  "issue comment") cat > /dev/null; echo comment >> "$(dirname "$0")/../posted"; echo '{"id":"4-1"}' ;;
  "issue view") echo '{"comments":[]}' ;;
  "work-item list") echo '[]' ;;
  "api /users/me") echo '{"login":"me"}' ;;
esac
exit 0
`;

let dir = "";
let bin = "";
let stateRun = 0;
const saved = {
  WORKIT_YOUTRACK_CONFIG: process.env.WORKIT_YOUTRACK_CONFIG,
  WORKIT_CONFIG: process.env.WORKIT_CONFIG,
  WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-yt-drafts-")));
  writeFileSync(
    path.join(dir, "youtrack.json"),
    JSON.stringify({ baseUrl: "https://acme.youtrack.cloud", timezone: "UTC" }),
  );
  process.env.WORKIT_YOUTRACK_CONFIG = path.join(dir, "youtrack.json");
  mkdirSync(path.join(dir, "config"), { recursive: true });
  process.env.WORKIT_CONFIG = path.join(dir, "config");
  bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "ytrack"), STUB);
  chmodSync(path.join(bin, "ytrack"), 0o755);
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  stateRun += 1;
  process.env.WORKIT_STATE_DIR = path.join(dir, `state-${stateRun}`);
});

/** The stub is a POSIX shell script. */
const it = process.platform === "win32" ? test.skip : test;

const ASK: YouTrackDeps = { writes: () => "ask" };

const call = async (argv: string[], json = false) => {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    json,
    cwd: dir,
    env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await run(argv, io, undefined, ASK);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const draft = (name: string, text: string): void => writeFileSync(path.join(dir, name), text);

const show = (argv: string[], json = false) => call([...argv, "--show"], json);
const posts = (): string[] => {
  try {
    return readFileSync(path.join(dir, "posted"), "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const block = (issue: string, text: string): string[] => [
  `--- comment on ${issue}: show this to the user verbatim in chat, in full (sha256 ${sha(text).slice(0, 12)}) ---`,
  text.trimEnd(),
  `--- end of comment on ${issue} ---`,
];

it("Given `workit youtrack note X --file f --show`, When the verb prints, Then its output holds the full text and its hash, not only the path, and nothing posts", async () => {
  const text = "Fixed the login loop\n\n- cause: a stale cookie\n- fix: clear it on 401\n";
  draft("note.md", text);
  const out = await show(["note", "AB2-7", "--file", "note.md"]);
  expect(out.code).toBe(0);
  expect(out.stdout).toBe(
    [
      ...block("AB2-7", text),
      "nothing was posted: once the user approves this exact text, run the same command without --show",
      "",
    ].join("\n"),
  );
  // The posting call prints the same text again before it asks.
  const asked = await call(["note", "AB2-7", "--file", "note.md"]);
  expect(asked.code).toBe(3);
  expect(asked.stdout).toBe([...block("AB2-7", text), ""].join("\n"));
  expect(asked.stderr).toContain("approval_needed");
  expect(posts()).toEqual([]);
});

it("Given a text never shown, When workit youtrack note posts it (writes ask or auto), Then it refuses naming the --show call, asks nothing and posts nothing (#1196)", async () => {
  draft("fresh.md", "Fresh text\n");
  const argv = ["note", "AB2-12", "--file", "fresh.md"];
  expect(youTrackAsk(argv, dir)).toBeNull();
  for (const deps of [ASK, { writes: () => "auto" as const }]) {
    let stdout = "";
    const io: Io = {
      json: true,
      cwd: dir,
      env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`, WORKIT_YT_WRITE: "1" },
      stdout: (text) => void (stdout += text),
      stderr: () => {},
    };
    const code = await run(argv, io, undefined, deps);
    const body = JSON.parse(stdout);
    expect(code).toBe(3);
    expect(body.error).toContain("draft_not_shown: nothing was posted");
    expect(body.unblock).toBe("workit youtrack note AB2-12 --file fresh.md --show");
    expect(body.data).toMatchObject({ reason: "draft_not_shown", posted: false });
    expect(body.data.approval).toBeUndefined();
  }
  expect(posts()).toEqual([]);
});

it("Given a note shown as text A and then edited to B, When the agent posts B without showing it, Then the verb refuses with the show command and both hashes, and posts nothing (#1196)", async () => {
  const before = "Herald v2 ships Friday\n";
  const after = "Herald v2 ships Friday, spelled right\n";
  draft("edit.md", before);
  expect((await show(["note", "AB2-13", "--file", "edit.md"])).code).toBe(0);
  expect(youTrackAsk(["note", "AB2-13", "--file", "edit.md"], dir)).not.toBeNull();
  draft("edit.md", after);
  expect(youTrackAsk(["note", "AB2-13", "--file", "edit.md"], dir)).toBeNull();
  const out = await call(["note", "AB2-13", "--file", "edit.md"]);
  expect(out.code).toBe(3);
  expect(out.stdout).toBe("");
  expect(out.stderr).toContain(
    `changed since it was shown (sha256 ${sha(before).slice(0, 12)}, now ${sha(after).slice(0, 12)})`,
  );
  expect(out.stderr).toContain("workit youtrack note AB2-13 --file edit.md --show");
  expect(posts()).toEqual([]);
  // Shown again, it asks for that exact text.
  expect((await show(["note", "AB2-13", "--file", "edit.md"])).code).toBe(0);
  expect((await call(["note", "AB2-13", "--file", "edit.md"])).stderr).toContain("approval_needed");
});

it("Given the draft file is edited and shown again, Then the output holds a diff from the previous text and the new full text", async () => {
  draft("rev.md", "Deployed to staging\nAll checks green\n");
  await show(["note", "AB2-8", "--file", "rev.md"]);
  const revised = "Deployed to staging\nTwo checks red: retrying\n";
  draft("rev.md", revised);
  const out = await show(["note", "AB2-8", "--file", "rev.md"]);
  expect(out.stdout).toContain(`(sha256 ${sha(revised).slice(0, 12)})`);
  expect(out.stdout).toContain(
    [
      "changed since last shown (- removed, + added):",
      " Deployed to staging",
      "-All checks green",
      "+Two checks red: retrying",
      "",
      "the new full text:",
      revised.trimEnd(),
      "--- end of comment on AB2-8 ---",
    ].join("\n"),
  );
  // Unchanged since that print: the whole text again, no diff.
  const same = await call(["note", "AB2-8", "--file", "rev.md"], true);
  expect(same.json().data.draft).toEqual({
    target: "youtrack:AB2-8:comment",
    sha256: sha(revised),
    text: revised,
    diff: null,
  });
});

it("Given a time-log text and an update with a comment, When they are shown, Then each prints its own text in full", async () => {
  const time = await show(["time", "AB2-9", "--minutes", "30", "--text", "Pairing on the parser"]);
  expect(time.stdout).toContain("--- time-log text on AB2-9: show this to the user verbatim");
  expect(time.stdout).toContain("\nPairing on the parser\n");
  const update = await show([
    "update",
    "AB2-9",
    "--markdown",
    "Done\nShipped in 1.2",
    "--state",
    "Done",
  ]);
  expect(update.stdout).toContain("--- comment on AB2-9: show this");
  expect(update.stdout).toContain("\nDone\nShipped in 1.2\n--- end of comment on AB2-9 ---");
});

it("Given an approval prompt for a long comment, When it renders, Then it holds every line of the comment, never cut, and the hashed subject is the full text (#1156)", async () => {
  const lines = Array.from({ length: 75 }, (_, index) => `line ${index + 1}`);
  const text = `${lines.join("\n")}\n`;
  draft("long.md", text);
  await show(["update", "AB2-10", "--file", "long.md"]);
  const out = await call(["update", "AB2-10", "--file", "long.md"], true);
  expect(out.code).toBe(3);
  const request = readApprovalRequest(out.json().data.approval);
  expect(request?.subject.comment).toBe(text);
  expect(request?.hash).toBe(approvalHash(request!));
  const rendered = renderApprovalRequest(request!);
  expect(rendered).toContain("    line 61\n");
  expect(rendered).toContain("    line 75\n");
  expect(rendered).not.toContain("more lines");
  // Changing only the last line changes what the yes binds to.
  const changed = {
    ...request!,
    subject: { ...request!.subject, comment: text.replace("line 75", "line 75!") },
  };
  expect(approvalHash(changed)).not.toBe(request?.hash);
  // The host prompt on the call itself: every line in what shows, every byte in its hash.
  const ask = youTrackAsk(["update", "AB2-10", "--file", "long.md"], dir);
  expect(ask?.text).toContain("    line 60\n    line 61\n");
  expect(ask?.text).toContain("    line 75");
  expect(ask?.text).not.toContain("more lines");
  draft("long.md", text.replace("line 75", "line 75!"));
  await show(["update", "AB2-10", "--file", "long.md"]);
  const next = youTrackAsk(["update", "AB2-10", "--file", "long.md"], dir);
  expect(next?.contentHash).toBeString();
  expect(next?.contentHash).not.toBe(ask?.contentHash);
});

it("Given the approved comment posts, Then its print is forgotten: the same text needs a new --show and the next draft starts fresh with no diff", async () => {
  draft("post.md", "First version\n");
  await show(["note", "AB2-11", "--file", "post.md"]);
  const asked = await call(["note", "AB2-11", "--file", "post.md"], true);
  expect(
    recordApprovalGrant({
      id: asked.json().data.approval,
      host: "terminal",
      session: null,
      toolUseId: null,
      via: "terminal",
    }).ok,
  ).toBe(true);
  const posted = await call(["note", "AB2-11", "--file", "post.md"], true);
  expect(posted.code).toBe(0);
  expect((await call(["note", "AB2-11", "--file", "post.md"], true)).json().data.reason).toBe(
    "draft_not_shown",
  );
  draft("post.md", "Second note\n");
  const next = await show(["note", "AB2-11", "--file", "post.md"], true);
  expect(next.json().data.draft.diff).toBeNull();
  expect(readFileSync(path.join(dir, "post.md"), "utf8")).toBe("Second note\n");
});

const TIMED = "Fixed the login loop.\n\nTotal time: 2h 15m\n";

it("Given a comment that holds time spent and --minutes, When --show prints it with --json, Then the warning has its own field and the draft is untouched (#1334)", async () => {
  for (const verb of ["note", "update"]) {
    const out = await show([verb, "AB2-20", "--markdown", TIMED, "--minutes", "135"], true);
    expect(out.code).toBe(0);
    expect(out.json().data).toMatchObject({
      shown: true,
      draft: { text: TIMED },
      timeInComment: {
        found: "Total time: 2h 15m",
        warning:
          'the comment may hold time spent ("Total time: 2h 15m"): if this is your own work time, take it out of the comment and give it to --minutes (now 135); otherwise leave the comment as it is',
      },
    });
    expect(out.stderr).toBe("");
  }
});

it("Given a comment that holds time spent and no --minutes, When it runs, Then stderr asks whether to log it and the call goes on to the usual ask (#1334)", async () => {
  const argv = ["update", "AB2-21", "--markdown", TIMED];
  const shown = await show(argv);
  expect(shown.code).toBe(0);
  expect(shown.stderr).toContain(
    'workit: warning: the comment may hold time spent ("Total time: 2h 15m"): if this is your own work time, take it out of the comment and ask the user whether to log it with --minutes <n>; otherwise leave the comment as it is',
  );
  expect(shown.stdout).not.toContain("warning");
  const asked = await call(argv, true);
  expect(asked.json().data).toMatchObject({
    reason: "approval_needed",
    timeInComment: { found: "Total time: 2h 15m" },
  });
});

it("Given a comment whose duration is content, When --show prints it, Then there is no warning (#1334)", async () => {
  const argv = ["note", "AB2-22", "--markdown", "The request times out after 30 min", "--minutes"];
  const json = await show([...argv, "45"], true);
  expect(json.json().data).not.toHaveProperty("timeInComment");
  expect((await show([...argv, "45"])).stderr).toBe("");
});

test("Given the help of note and update, When it is read, Then the comment is named with the rule that time goes to --minutes (#1334)", () => {
  const youtrack = VERBS.find((verb) => verb.name === "youtrack")!;
  for (const name of ["note", "update"]) {
    const sub = youtrack.subcommands!.find((entry) => entry.name === name)!;
    const lines = subcommandHelp(youtrack, sub).text.split("\n");
    // The first line under the usage, whose first flag is the comment's.
    expect(lines[0]).toContain("--markdown");
    expect(lines[2]).toMatch(
      /^(?:Post a c|C)omment \(time goes to --minutes, never into the comment/u,
    );
    expect(lines[2]).toContain("--text is");
  }
});
