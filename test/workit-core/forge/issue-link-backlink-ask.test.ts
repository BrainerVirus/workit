// #780 review: a YouTrack backlink is a YouTrack write, so in ask mode (the
// default) it never posts behind WORKIT_YT_WRITE alone. The PR still opens;
// the backlink records a request through the approval channel and is pending
// until the user's yes, which a re-run of `workit pr create` consumes.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { inlineAskFor, inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import { recordApprovalGrant } from "@/packages/workit-core/src/approvals/store";
import { showDraft } from "@/packages/workit-core/src/core/youtrack-tools";
import { postBacklinks, type IssueLink } from "@/packages/workit-core/src/forge/issue-link";
import type { ResolvedForge } from "@/packages/workit-core/src/forge/resolve";
import { useConfigHome } from "../../shared/grant-home";

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-backlink-ask-")));
const saved = {
  WORKIT_YOUTRACK_CONFIG: process.env.WORKIT_YOUTRACK_CONFIG,
  WORKIT_CONFIG: process.env.WORKIT_CONFIG,
  WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
};
let stateRun = 0;
beforeAll(() => {
  process.env.WORKIT_YOUTRACK_CONFIG = path.join(dir, "youtrack.json");
  process.env.WORKIT_CONFIG = dir;
});
// Each test gets its own approvals registry, never the real one.
beforeEach(() => {
  process.env.WORKIT_STATE_DIR = path.join(dir, `state-${++stateRun}`);
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(dir, { recursive: true, force: true });
});

const resolved = {
  forge: { kind: "github", apiHost: "github.com", repo: "o/r" },
} as unknown as ResolvedForge;
const LINK = { tracker: "youtrack", id: "IRPT-74", repo: null, host: null } as unknown as IssueLink;
const PR = { number: 5, url: "https://github.com/o/r/pull/5" };
/** No ytrack anywhere: a post attempt would fail, never reach a tracker. */
const env = { PATH: path.join(dir, "empty"), WORKIT_YT_WRITE: "1" };

test("Given the default (ask), When pr create backlinks a YouTrack issue, Then it is pending on a youtrack-write request to approve, even with WORKIT_YT_WRITE=1", async () => {
  const [outcome] = await postBacklinks(dir, resolved, PR, [LINK], { env });
  expect(outcome).toMatchObject({ issue: "IRPT-74", status: "pending" });
  expect(outcome.approval).toMatch(/^ap_[a-z2-7]{8}$/u);
  expect(outcome.note).toStartWith("approval_needed: nothing was posted");
  // #864: the one pending request needs no id at the terminal.
  expect(outcome.note).toContain("run `workit approve` as its own call");
  expect(outcome.note).toContain("re-run workit pr create to post it once");
});

test("Given Claude Code, When the backlink is pending, Then the note names one plain workit youtrack call whose host ask shows the full backlink text, with no id", async () => {
  for (const host of [{ CLAUDECODE: "1" }]) {
    const [outcome] = await postBacklinks(dir, resolved, PR, [LINK], { env: { ...env, ...host } });
    expect(outcome).toMatchObject({ issue: "IRPT-74", status: "pending" });
    // The posting call, past its `--show` step (#1196).
    const call = /`(workit youtrack note [^`]+?)(?<! --show)`/u.exec(outcome.note ?? "")?.[1] ?? "";
    expect(outcome.note).toContain(`\`${call} --show\``);
    expect(call, JSON.stringify(host)).toStartWith("workit youtrack note IRPT-74 --markdown ");
    expect(outcome.note).not.toMatch(/ap_[a-z2-7]{8}|workit approve/u);
    const plain = inlineCallIn(call);
    expect(plain?.plain).toBe(true);
    // Show, then post (#1196): the agent prints the backlink with --show first.
    if (plain?.plain) showDraft("youtrack:IRPT-74:comment", plain.words.at(-1) ?? "");
    const ask = plain?.plain ? inlineAskFor(plain.words, dir) : null;
    expect(ask?.text).toContain("Linked from PR #5: https://github.com/o/r/pull/5");
  }
});

test("Given youtrack.writes auto in the account's sealed file, Then the backlink keeps today's WORKIT_YT_WRITE gate", async () => {
  // Only the account's own, sealed file gives auto (#819): a temp account home.
  const home = useConfigHome("wk-backlink-ask-config-");
  try {
    writeFileSync(
      path.join(home.configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [{ name: "w", glob: `${dir}/**`, youtrack: { writes: "auto" } }],
      }),
    );
    const [gated] = await postBacklinks(dir, resolved, PR, [LINK], { env: { PATH: env.PATH } });
    expect(gated).toMatchObject({ status: "failed" });
    expect(gated.note).toContain("WORKIT_YT_WRITE=1");
  } finally {
    home.restore();
    process.env.WORKIT_CONFIG = dir;
  }
});

/** A ytrack whose comment POST gets no answer: it keeps the body in `sent` and adds nothing to the issue. */
const STUB = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const file = (name) => path.join(path.dirname(process.argv[1]), name);
if (args[0] === "issue" && args[1] === "view") {
  const texts = fs.existsSync(file("landed")) ? [fs.readFileSync(file("landed"), "utf8")] : [];
  process.stdout.write(JSON.stringify({ comments: texts.map((text) => ({ id: "4-1", text })) }));
} else if (args[0] === "api") process.stdout.write(JSON.stringify({ login: "me" }));
else {
  fs.appendFileSync(file("posts"), "post\\n");
  fs.writeFileSync(file("sent"), fs.readFileSync(0, "utf8"));
  process.stderr.write("ytrack: POST https://yt.example.test: request timed out after 30s (YTRACK_TIMEOUT)\\n");
  process.exit(1);
}
`;

/** Runs `body` with the stub on PATH and the account's youtrack.writes set to `writes`. */
const withStub = async (
  writes: "ask" | "auto",
  body: (at: (name: string) => string) => Promise<void>,
) => {
  const bin = mkdtempSync(path.join(dir, "bin-"));
  writeFileSync(path.join(bin, "ytrack"), STUB);
  chmodSync(path.join(bin, "ytrack"), 0o755);
  const before = ["PATH", "WORKIT_NO_YTRACK", "WORKIT_YT_WRITE"].map(
    (key) => [key, process.env[key]] as const,
  );
  const home = useConfigHome("wk-backlink-lost-config-");
  try {
    writeFileSync(
      path.join(home.configDir, "workspaces.json"),
      JSON.stringify({ workspaces: [{ name: "w", glob: `${dir}/**`, youtrack: { writes } }] }),
    );
    process.env.PATH = [bin, process.env.PATH ?? ""].join(path.delimiter);
    process.env.WORKIT_YT_WRITE = "1";
    delete process.env.WORKIT_NO_YTRACK;
    await body((name) => path.join(bin, name));
  } finally {
    home.restore();
    process.env.WORKIT_CONFIG = dir;
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
};

const backlink = async () =>
  (await postBacklinks(dir, resolved, PR, [LINK], { env: { WORKIT_YT_WRITE: "1" } }))[0];
const requests = (): string[] => {
  const at = path.join(process.env.WORKIT_STATE_DIR ?? "", "approvals", "requests");
  return existsSync(at) ? readdirSync(at) : [];
};

// The stub is a script with a shebang, which Windows does not run as `ytrack`.
for (const writes of ["ask", "auto"] as const)
  test.skipIf(process.platform === "win32")(
    `Given writes ${writes} and a backlink whose post got no answer, When pr create runs again, Then it neither posts nor asks until the issue shows it`,
    () =>
      withStub(writes, async (at) => {
        if (writes === "ask") {
          const pending = await backlink();
          expect(pending.status).toBe("pending");
          const granted = recordApprovalGrant({
            id: pending.approval ?? "",
            host: "terminal",
            session: null,
            toolUseId: null,
            via: "terminal",
          });
          expect(granted.ok).toBe(true);
        }
        expect((await backlink()).status).toBe("unknown");
        const asked = requests();

        const again = await backlink();
        expect(again.status).toBe("unknown");
        expect(again.note).toContain("may still land");
        expect(again.approval).toBeUndefined();
        expect(requests()).toEqual(asked);
        expect(readFileSync(at("posts"), "utf8")).toBe("post\n");

        writeFileSync(at("landed"), readFileSync(at("sent"), "utf8"));
        expect((await backlink()).status).toBe("already_done");
        expect(readFileSync(at("posts"), "utf8")).toBe("post\n");
      }),
  );

test.skipIf(process.platform === "win32")(
  "Given a pending record that cannot be written, When pr create backlinks, Then it says so and posts nothing, without a crash",
  () =>
    withStub("auto", async (at) => {
      const youtrack = path.join(process.env.WORKIT_STATE_DIR ?? "", "youtrack");
      mkdirSync(youtrack, { recursive: true });
      writeFileSync(path.join(youtrack, "pending"), "not a directory");
      const outcome = await backlink();
      expect(outcome.status).toBe("unknown");
      expect(outcome.note).toContain("pending");
      expect(existsSync(at("posts"))).toBe(false);
    }),
);
