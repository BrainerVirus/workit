import { afterEach, describe, expect, test } from "bun:test";
import {
  allowSecrets,
  findSecrets,
  passwordLines,
  writeRefusal,
} from "@/packages/workit-core/src/forge/outgoing";
import { runLimited } from "@/packages/workit-core/src/forge/exec";
import { ytrackBackend } from "@/packages/workit-core/src/core/youtrack-backend";

// Every value is put together here, so that no scanner takes this file for a leak.
const BODY = "q7Rk2mXv9LpT4sWz8NbY3cHd6FgJ5aKe1QuV";
const HEX = "9f3a7c1e5b2d8046af13c7e95b0d2846";
const GITHUB = `gh${"p"}_${BODY}`;

afterEach(() => allowSecrets(false));

describe("findSecrets", () => {
  test.each([
    ["a GitHub token", `use ${GITHUB} for it`],
    ["a GitHub token", `github_${"pat"}_${BODY}`],
    ["a GitLab token", `gl${"pat"}-${BODY.slice(0, 20)}`],
    ["an npm token", `np${"m"}_${BODY}`],
    ["a YouTrack token", `perm${"-"}YW5h.V29ya2l0.${BODY.slice(0, 24)}`],
    ["a Shopify token", `shp${"at"}_${HEX}`],
    ["a Google OAuth token", `ya29${"."}${BODY}`],
    ["a Google OAuth secret", `GOC${"SPX"}-${BODY.slice(0, 28)}`],
    ["a private key", `-----BEGIN RSA ${"PRIVATE"} KEY-----\nMIIEow${BODY}\n`],
    ["a URL with a login", `clone https://ana:${"Tr4p"}ezoid@git.test/o/r`],
    ["a URL with a login", `postgres://admin:${"gat"}ito@db.test/x`],
    ["a login for curl", `curl -s -u ana:${"Tr4p"}ezoid https://x.test`],
    ["a login header", `Authorization: Bearer ${BODY.slice(0, 20)}`],
    ["a webhook address", `https://hooks.slack.com/services/T01/B02/${BODY.slice(0, 24)}`],
    ["a value given to a secret's name", `DB_PASSWORD=${"Tr4p"}ezoid!9`],
    ["a value given to a secret's name", `"apiKey": "${BODY.slice(0, 16)}"`],
    ["a value given to a secret's name", `api_key: ${HEX}`],
    ["a value given to a secret's name", `run it with --client-secret ${BODY.slice(0, 16)}`],
    ["a value given to a secret's name", `https://x.test/cb?access_token=${BODY.slice(0, 16)}`],
  ])("Given %s, Then its line and kind are named and never its value", (kind, text) => {
    const found = findSecrets(`first line\nsecond\n${text}`);
    expect(found.map((each) => each.kind)).toEqual([kind]);
    expect(found[0].line).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(found)).not.toContain(BODY.slice(0, 16));
  });

  test("Given stand-ins, names and talk about secrets, Then nothing is found", () => {
    for (const text of [
      `set GH_TOKEN=gh${"p"}_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
      `gh${"p"}_${"a".repeat(36)}`,
      `gh${"p"}_abcdefghijklmnopqrstuvwxyz0123456789`,
      `a fake token ${GITHUB}`,
      `fixture: ${GITHUB}`,
      "GH_TOKEN=<token>",
      "GH_TOKEN=$TOKEN workit pr create",
      'token: "${{ secrets.GITHUB_TOKEN }}"',
      "password=[REDACTED]",
      "DB_PASSWORD=changeme123",
      "https://user:password@host/x",
      "https://$USER:$PASS@host/x",
      "https://ana@host.test/x",
      `-----BEGIN ${"PRIVATE"} KEY----- starts one`,
      "tokens: 128000 in, 4096 out",
      "token: process.env.TOKEN_2",
      "secret: src/a1/b2.ts",
      "api_key: string | undefined",
      "password: the one from the vault",
      `head 1449a1144cd6${"0".repeat(4)} token_count=8000`,
      "signing-key: ssh-ed25519",
      "the password is wrong",
    ])
      expect(findSecrets(text), text).toEqual([]);
  });

  test("Given hostile text of 200 KB, Then it ends", () => {
    for (const unit of [
      "token=",
      "a-",
      "--token-",
      "curl ",
      "https://",
      "a:",
      `-----BEGIN ${"PRIVATE"} KEY-----`,
      "A: b\n",
    ])
      expect(findSecrets(unit.repeat(200_000 / unit.length)), unit).toEqual([]);
  });

  test("Given a password in plain words, Then its line is a warning and no secret", () => {
    const text = "Notes\nthe password is hunter\nuser ana, password gatito\nthe password is wrong";
    expect([passwordLines(text), findSecrets(text)]).toEqual([[2, 3], []]);
  });
});

describe("the writes themselves", () => {
  const input = JSON.stringify({ title: "t", body: `one\ntwo ${GITHUB}` });
  const forge = () => {
    const calls: string[] = [];
    const runner = (_bin: string, args: readonly string[]) => {
      calls.push(args.join(" "));
      return { status: 0, stdout: "{}", stderr: "", timedOut: false, missing: false };
    };
    return { calls, runner };
  };

  test("Given a text that a verb built with a secret, When it is written to a forge, Then nothing is sent", () => {
    const { calls, runner } = forge();
    const args = ["api", "-X", "POST", "repos/o/r/issues", "--input", "-"];
    const run = runLimited(runner, "gh", args, { timeoutMs: 1, input }, true);
    expect(calls).toEqual([]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("line 2 (a GitHub token)");
    expect(run.stderr).not.toContain(BODY);
    allowSecrets(true);
    runLimited(runner, "gh", args, { timeoutMs: 1, input }, true);
    expect(calls).toHaveLength(1);
  });

  test("Given a YouTrack comment or work item with a secret, Then ytrack does not run", async () => {
    const calls: string[][] = [];
    const yt = ytrackBackend((args) => {
      calls.push(args);
      return { status: 0, stdout: "{}", stderr: "", missing: false };
    });
    const said = await yt.addComment("ABC-1", `see ${GITHUB}`);
    const logged = await yt.addWorkItem("ABC-1", { minutes: 5, text: GITHUB, dateMs: 0 });
    expect([said, logged]).toMatchObject([
      { ok: false, outcome: "not_applied" },
      { ok: false, outcome: "not_applied" },
    ]);
    expect(calls).toEqual([]);
  });

  test("Given a harmless text, Then there is no refusal", () => {
    expect(writeRefusal(["-f", "body=the token is wrong"], '{"body":"ok"}')).toBeNull();
  });
});
