import { afterEach, describe, expect, test } from "bun:test";
import {
  allowSecrets,
  findSecrets,
  messageRefusal,
  passwordLines,
  writeRefusal,
} from "@/packages/workit-core/src/forge/outgoing";
import { apiWrite, runLimited } from "@/packages/workit-core/src/forge/exec";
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
    ["a Twilio key", `S${"K"}${HEX}`],
    ["a Linear API key", `lin_${"api"}_${BODY}`],
    ["an Atlassian token", `ATA${"TT"}3x${BODY}`],
    ["a Telegram bot token", `7492816350:${"AA"}${BODY}`],
    ["a Telegram bot token", `https://api.telegram.org/bot123456789:${"AA"}${BODY}/sendMessage`],
    ["a Google OAuth token", `ya29${"."}${BODY}`],
    ["a Google OAuth secret", `GOC${"SPX"}-${BODY.slice(0, 28)}`],
    ["a private key", `-----BEGIN RSA ${"PRIVATE"} KEY-----\nMIIEow${BODY}\n`],
    ["a URL with a login", `clone https://ana:${"Tr4p"}ezoid@git.test/o/r`],
    ["a URL with a login", `postgres://admin:${"gat"}ito@db.acme.io/x`],
    ["a login for curl", `curl -s -u ana:${"Tr4p"}ezoid https://x.test`],
    ["a login for curl", `curl -u ana:${"gat"}ito https://api.acme.io/v1`],
    ["a login for curl", `curl https://api.acme.io/v1 -u ana:${"gat"}ito`],
    ["a login for curl", `curl -u ana:${"gat"}ito "$API_URL"`],
    ["a password for sshpass", `sshpass -p ${"Tr4p"}ezoid ssh deploy@prod.acme.io`],
    ["a password for sshpass", `sshpass -p ${"gat"}ito ssh deploy@prod.acme.io`],
    ["a password for sshpass", `sshpass -p "${"Tr4p"}ezoid 9" ssh deploy@prod.acme.io`],
    ["a password for mysql", `mysql -u root -p${"Tr4p"}ezoid app`],
    ["a password for mysql", `mysql -u root --password=${"Tr4p"}ezoid app`],
    ["a password for mysql", `mysqldump -h db.acme.io -u admin -p${"gat"}ito app`],
    ["a password for mysql", `mysql -u root --password=${"gat"}ito app`],
    ["a login header", `Authorization: Bearer ${BODY.slice(0, 20)}`],
    ["a webhook address", `https://hooks.slack.com/services/T01/B02/${BODY.slice(0, 24)}`],
    ["a value given to a secret's name", `DB_PASSWORD=${"Tr4p"}ezoid!9`],
    ["a value given to a secret's name", `password = ${"win"}ter2026`],
    ["a value given to a secret's name", `passwd: ${"gat"}ito99`],
    ["a value given to a secret's name", `DB_PASSWORD=${"sun"}shine42`],
    ["a value given to a secret's name", `passphrase: ${"lun"}a2026`],
    ["a value given to a secret's name", `pwd: ${"cat"}9876`],
    ["a value given to a secret's name", `senha = ${"gat"}o2026`],
    ["a value given to a secret's name", `"apiKey": "${BODY.slice(0, 16)}"`],
    ["a value given to a secret's name", `api_key: ${HEX}`],
    ["a value given to a secret's name", `run it with --client-secret ${BODY.slice(0, 16)}`],
    ["a value given to a secret's name", `https://x.test/cb?access_token=${BODY.slice(0, 16)}`],
  ])("Given %s, Then its line and kind are named and never its value", (kind, text) => {
    const found = findSecrets(`first line\nsecond\n${text}`);
    expect(found.map((each) => each.kind)).toEqual([kind]);
    expect(found[0].line).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(found)).not.toContain(BODY.slice(0, 16));
    expect(JSON.stringify(found)).not.toContain("Tr4pezoid");
    expect(JSON.stringify(found)).not.toContain("gatito");
    expect(JSON.stringify(found)).not.toContain("winter2026");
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
      "mysql -u root -p db",
      'mysql -u root -p"$MYSQL_PWD" db',
      "mysql -h localhost -u app -pappdev app",
      'sshpass -p "$PASS" ssh host',
      "sshpass -p password ssh host",
      "password: sha256",
      "password: base64",
      "password: argon2id",
      "token: Optional[str2]",
      "password: Optional[str2]",
      "token: Token2<string>",
      "api_key: List[Optional[str2]]",
      "secret: Promise<Token2<string>>",
      "section_start:1700000000:prepare_executor_long_section_name_for_gitlab_ci_job",
    ])
      expect(findSecrets(text), text).toEqual([]);
  });

  test("Given what pages of documentation write, Then nothing is found", () => {
    const pages = `
psql postgres://postgres:postgres@localhost:5432/app
DATABASE_URL=postgresql://user:password@localhost/app
mysql://root:root@127.0.0.1:3306/shop
mongodb://admin:admin123@localhost:27017/?authSource=admin
redis://default:redispass@redis:6379/0
amqp://guest:guest@rabbitmq:5672/
https://admin:admin@example.com/login
https://user:pass@api.example.org/v1
postgres://app:app_dev@db/app_test
curl -u admin:admin http://localhost:9000/api
curl -u user:password https://api.example.com
curl -u "$USER:$TOKEN" https://api.example.com
curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com
curl -H "Authorization: Bearer <your token>" https://api.example.com
Authorization: Bearer \${TOKEN_V2}
Authorization: Basic <base64 of user:password>
Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c
AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE
AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
.sk-button-primary-hover-state { color: red }
class="sk-circle-fade-dot sk-loading-indicator-large"
password: P@ssw0rd
password: Passw0rd!
DB_PASSWORD=changeme2024
DB_PASSWORD=\${DB_PASSWORD:-postgres16}
SECRET_KEY=your-secret-key-256-bit
api_key = "YOUR_API_KEY_123"
apiKey: "abc123def456"
token = os.environ["GH_TOKEN_2"]
token: \${{ secrets.NPM_TOKEN2 }}
token=$(gh auth token --hostname h2)
const token = getToken2(session)
password = hashPassword(input, 10)
"password": "string, 8-64 characters"
| \`token\` | string | the session token, 32 bytes |
| API_KEY | required | read once |
| password | min 12 | max 64 |
| tokens | 128k | 200k |
access_token: string; // base64url
export SONAR_TOKEN=xxxxxxxxxxxxxxxxx1
github_token: gh${"p"}_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
gl${"pat"}-xxxxxxxxxxxxxxxxxxxx
secretKeyRef: { name: db-secret2, key: password }
private_key: ~/.ssh/id_ed25519
private_key_path=/etc/ssl/key1.pem
signing_key: SHA256:abc
credentials: include
token_type: at+jwt
tokenizer: cl100k_base
max_tokens: 4096
password=[a-z0-9]{12,64}
/token=([A-Za-z0-9_-]+)/
NPM_TOKEN=np${"m"}_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
OPENAI_API_KEY=sk-...abcd
STRIPE_KEY=sk_${"test"}_xxxxxxxxxxxxxxxxxxxxxxxx
secret: k8s/overlays/v2/secret.yaml
api_key: test-key-1
token: csrf-token-v2
token: 00000000-0000-0000-0000-000000000000
`
      .trim()
      .split("\n");
    expect(pages.length).toBeGreaterThan(55);
    expect(pages.filter((line) => findSecrets(line).length > 0)).toEqual([]);
  });

  test("Given a sign of a stand-in inside a value, Then it is still a secret", () => {
    const value = `Xk9$mQ2${"vLp7"}`;
    for (const text of [
      `DB_PASSWORD=${value}`,
      `| DB_PASSWORD | ${value} |`,
      `| DB_PASSWORD | \`${value}\` |`,
      `postgres://app:${value}@db.acme.io/x`,
      `postgres://app:${value}@localhost/x`,
      `password: ${value.replace("$", "[")}`,
      `password: ${value.replace("$", "{")}`,
      `password: $${value}`,
    ])
      expect(findSecrets(text), text).toHaveLength(1);
    for (const name of ["$DB_PASSWORD", "${DB_PASSWORD}", "<db-password-1>", "[DB_PASSWORD_1]"])
      expect(findSecrets(`DB_PASSWORD=${name}`), name).toEqual([]);
  });

  test("Given many secrets, Then each has its line", () => {
    const text = `x\nDB_PASSWORD=${"Tr4p"}ezoid!9\n`.repeat(5_000);
    expect(findSecrets(text).map(({ line }) => line)).toEqual(
      Array.from({ length: 5_000 }, (_, at) => 2 * at + 2),
    );
  });

  test("Given hostile text of 200 KB, Then it ends", () => {
    for (const unit of [
      "token=",
      "a-",
      "--token-",
      "curl ",
      "mysql ",
      "sshpass ",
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

  test("Given a refused push message, Then the advice covers rebased commits from somebody else too", () => {
    const refusal = messageRefusal([{ ref: "commit abc1234", text: `fix: x\n\n${GITHUB}` }]);
    expect(refusal).not.toBeNull();
    expect(refusal!.unblock).not.toContain("of your own");
    expect(refusal!.unblock).toContain("someone else's rebased commit");
    expect(refusal!.error).not.toContain(BODY);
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
    const said = apiWrite(runner, "gh", "github.com", args, "issue", 1, input);
    expect(calls).toEqual([]);
    expect([run.status, said]).toEqual([
      1,
      {
        ok: false,
        code: "blocked",
        error:
          "secret_in_text: nothing was sent; the text holds a secret: the text line 2 (a GitHub token)",
        unblock: expect.stringContaining("--allow-secret"),
      },
    ]);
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
      {
        ok: false,
        outcome: "not_applied",
        error: expect.stringMatching(/^secret_in_text: nothing was sent/u),
      },
      { ok: false, outcome: "not_applied", unblock: expect.stringContaining("--allow-secret") },
    ]);
    expect(calls).toEqual([]);
  });

  test("Given a harmless text, Then there is no refusal", () => {
    expect(writeRefusal(["-f", "body=the token is wrong"], '{"body":"ok"}')).toBeNull();
  });
});
