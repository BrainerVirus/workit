import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// #1246: `workit git commit` scans added lines of staged files for provider-format
// secrets before committing, never prints the secret value, and reads
// `.workit/security-allow` strictly from HEAD.

setDefaultTimeout(60_000);

const SYNTH_TOKEN = ["ghp", "k9M2p4Q7r1T8v3W6x5Z0a2B4c6D8e0F2g4H6"].join("_");

const fingerprint = (rule: string, filePath: string, lineText: string): string =>
  createHash("sha256")
    .update(`${rule}\0${filePath}\0${lineText.trim().replace(/\s+/gu, " ")}`, "utf8")
    .digest("hex");

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-commit-secret-");
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const setup = () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({
      branchPolicy: { preset: "github-flow" },
      commitPolicy: { preset: "conventional" },
    }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("switch", "-q", "-c", "feature/sec");
  return repo;
};

const commit = async (repo: RemoteRepo, args: string[]) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(["git", "commit", "--json", ...args], io);
  return {
    code,
    stdout,
    stderr,
    json: () => JSON.parse(stdout) as { ok: boolean; error?: string; unblock?: string },
  };
};

test("Given a staged file adding a provider-format secret token, When workit git commit runs, Then it refuses naming file, line and kind without printing the secret value, and fixing the file allows the retry to commit", async () => {
  const repo = setup();
  const before = repo.git("rev-parse", "HEAD");
  repo.write("src/client.ts", `export const api = "ok";\nexport const token = "${SYNTH_TOKEN}";\n`);

  const refused = await commit(repo, ["-m", "feat: add client", "--", "src/client.ts"]);
  expect(refused.code).toBe(3);
  expect(refused.stdout).not.toContain(SYNTH_TOKEN);
  expect(refused.stderr).not.toContain(SYNTH_TOKEN);
  const payload = refused.json();
  expect(payload.error).toContain("secret_in_diff");
  expect(payload.error).toContain("src/client.ts:2");
  expect(payload.error).toContain("a GitHub token");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);

  // Removing the secret and retrying the same path-form commit succeeds cleanly.
  repo.write(
    "src/client.ts",
    'export const api = "ok";\nexport const token = process.env.TOKEN;\n',
  );
  const retried = await commit(repo, ["-m", "feat: add client", "--", "src/client.ts"]);
  expect(retried.code, retried.stderr).toBe(0);
  expect(repo.git("rev-parse", "HEAD")).not.toBe(before);
});

test("Given .workit/security-allow staged alongside a secret, When workit git commit runs, Then it still refuses because the allowlist is read strictly from HEAD", async () => {
  const repo = setup();
  const secretLine = `export const token = "${SYNTH_TOKEN}";`;
  const fp = fingerprint("github-token", "src/client.ts", secretLine);
  repo.write("src/client.ts", `${secretLine}\n`);
  repo.write(".workit/security-allow", `${fp} trying to self-allow in staged commit\n`);

  const refused = await commit(repo, ["-m", "feat: add client", "--all"]);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("secret_in_diff");
  expect(refused.stdout).not.toContain(SYNTH_TOKEN);
});

test("Given .workit/security-allow already committed on HEAD with a matching fingerprint and reason, When workit git commit stages that line, Then it succeeds (both line and JSON formats)", async () => {
  const secretLine = `export const token = "${SYNTH_TOKEN}";`;
  const fp = fingerprint("github-token", "src/fixture.ts", secretLine);

  for (const allowText of [
    `${fp} synthetic fixture approved on base\n`,
    JSON.stringify({
      entries: [{ fingerprint: fp, reason: "synthetic fixture approved on base" }],
    }),
  ]) {
    const repo = setup();
    repo.write(".workit/security-allow", allowText);
    const seed = await commit(repo, [
      "-m",
      "chore: seed security allowlist",
      "--",
      ".workit/security-allow",
    ]);
    expect(seed.code, seed.stderr).toBe(0);

    repo.write("src/fixture.ts", `${secretLine}\n`);
    const committed = await commit(repo, ["-m", "test: add fixture", "--", "src/fixture.ts"]);
    expect(committed.code, committed.stderr).toBe(0);
  }
});

test("Given a staged file with obvious stand-in tokens, When workit git commit runs, Then it does not false-fire", async () => {
  const repo = setup();
  repo.write(
    "src/docs-example.ts",
    [
      'export const placeholder = "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";',
      `const fake_token = "${SYNTH_TOKEN}";`,
      'export const style = "sk-button-primary-hover-2";',
      "",
    ].join("\n"),
  );
  const res = await commit(repo, [
    "-m",
    "docs: add stand-in examples",
    "--",
    "src/docs-example.ts",
  ]);
  expect(res.code, res.stderr).toBe(0);
});
