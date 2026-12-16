import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// #1159: a commit_style refusal names the allowed types and a rewrite of the
// refused subject, and its unblock is that retry, not a copy of the refusal.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-commit-policy-");
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const setup = (commitPolicy: Record<string, unknown>, subjects?: string[]) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" }, commitPolicy }),
  );
  const repo = makeRemoteRepo(subjects);
  repos.push(repo);
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  return repo;
};

const commit = async (repo: RemoteRepo, message: string) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(["git", "commit", "--json", "-m", message, "--", "a.txt"], io);
  return { code, json: () => JSON.parse(stdout) as { error: string; unblock: string } };
};

const TYPES = "feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert";

test("Given a conventional commit policy, When the subject leads with a ticket key, Then the refusal names the allowed types and the rewrite moves the key to the end", async () => {
  const repo = setup({ preset: "conventional" });
  const head = repo.git("rev-parse", "HEAD");
  const refused = await commit(repo, "KEY-123: fix the prompt");
  expect(refused.code).toBe(3);
  const { error, unblock } = refused.json();
  expect(error).toContain("commit_style");
  expect(error).toContain(`the allowed types are ${TYPES}`);
  expect(unblock).toContain('"fix(<scope>): fix the prompt (KEY-123)"');
  expect(unblock.startsWith("workit git commit -m ")).toBe(true);
  expect(error).not.toContain(unblock);
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
});

test("Given a conventional commit policy, When the type is not one it allows, Then the refusal lists the allowed types and maps the type", async () => {
  const repo = setup({ preset: "conventional" });
  const refused = await commit(repo, "security(db): x");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain(`the allowed types are ${TYPES}`);
  expect(refused.json().unblock).toBe('workit git commit -m "fix(db): x" -- <paths>');
});

test("Given commitPolicy auto on a conventional history, When the subject is not conventional, Then the same types and rewrite are named", async () => {
  const repo = setup({ preset: "auto" }, ["feat: one", "fix: two", "chore: three"]);
  const refused = await commit(repo, "Fixed the 2FA prompt");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("commitPolicy auto");
  expect(refused.json().error).toContain(TYPES);
  expect(refused.json().unblock).toContain('"fix(<scope>): fixed the 2FA prompt"');
});

test("Given a subject with no evident type, Then the unblock is the template with the type list", async () => {
  const repo = setup({ preset: "conventional" });
  const refused = await commit(repo, "the prompt");
  expect(refused.json().unblock).toBe(
    `workit git commit -m "<type>(<scope>): <subject>" -- <paths>  # <type> one of ${TYPES}`,
  );
});
