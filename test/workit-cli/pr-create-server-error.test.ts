import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import type { CliRun } from "@/packages/workit-core/src/forge/exec";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  replyError,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1167: a create the forge answered with a 5xx may have opened the PR. It is
// looked up before it is sent again, so one PR is reported and none doubled.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-create-5xx-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const EMPTY_500: CliRun = {
  ...replyError("unexpected end of JSON input"),
  http: { status: 500, headers: { "x-github-request-id": "AB12:34", "x-request-id": "AB12:34" } },
};
const GL = "projects/group%2Fproject";
const GL_FIND = `GET ${GL}/merge_requests?source_branch=feature%2Fx&order_by=created_at&sort=desc&per_page=20`;

type Forge = {
  kind: "github" | "gitlab";
  post: string;
  /** The routes, where the PR is listed once `exists()`. */
  routes: (exists: () => boolean) => Record<string, Reply>;
  opened: string;
  exists: string;
};
const FORGES: Forge[] = [
  {
    kind: "github",
    post: "POST repos/o/r/pulls",
    routes: (exists) => ({
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "graphql find": () => fixture(exists() ? "github/find-pr.json" : "github/find-none.json"),
    }),
    opened: JSON.stringify({
      number: 12,
      html_url: "https://github.com/o/r/pull/12",
      state: "open",
      head: { ref: "feature/x", sha: "{{HEAD}}" },
    }),
    exists: "gh: Validation Failed (HTTP 422)",
  },
  {
    kind: "gitlab",
    post: `POST ${GL}/merge_requests`,
    routes: (exists) => ({
      "GET user": fixture("gitlab/user.json"),
      [`GET ${GL}`]: fixture("gitlab/project.json"),
      [GL_FIND]: () => (exists() ? fixture("gitlab/find-mr.json") : "[]"),
    }),
    opened: fixture("gitlab/mr-failing-thread.json"),
    exists: "glab: Another open merge request already exists (HTTP 409)",
  },
];

/** `pr create` where POST number n gets `posts[n - 1]`, and the PR is listed once `exists(posts sent, lookups)`. */
const create = async (
  forge: Forge,
  posts: Reply[],
  exists: (sent: number, lookups: number) => boolean,
) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo(forge.kind);
  repos.push(repo);
  let sent = 0;
  let lookups = 0;
  const waited: number[] = [];
  const substitute = (text: string) => text.replaceAll("{{HEAD}}", repo.head);
  const runner = replayRunner(
    {
      ...forge.routes(() => {
        lookups += 1;
        return exists(sent, lookups);
      }),
      [forge.post]: (call) => {
        const next = posts[Math.min(sent, posts.length - 1)];
        sent += 1;
        const value = typeof next === "function" ? next(call) : next;
        return typeof value === "string" ? substitute(value) : value;
      },
    },
    repo.subs,
  );
  Object.assign(forgeDeps, {
    runner,
    sleep: async (ms: number) => void waited.push(ms),
    now: () => 0,
  });
  let stdout = "";
  const code = await main(["pr", "create", "--base", "main", "--title", "feat: x", "--json"], {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  return { code, doc: JSON.parse(stdout), sent: () => sent, waited };
};

for (const forge of FORGES) {
  test(`Given an empty 500 on create and a PR that exists after all (${forge.kind}), Then that PR is reported and the create is not sent twice`, async () => {
    const result = await create(forge, [EMPTY_500], (sent) => sent > 0);
    expect(result.code, JSON.stringify(result.doc)).toBe(0);
    expect(result.doc.data).toMatchObject({ number: 12, created: true });
    expect(result.sent()).toBe(1);
  });

  test(`Given an empty 500 that opened nothing (${forge.kind}), Then after a lookup the create is sent again and opens the PR`, async () => {
    const result = await create(forge, [EMPTY_500, forge.opened], () => false);
    expect(result.code, JSON.stringify(result.doc)).toBe(0);
    expect(result.doc.data).toMatchObject({ number: 12, created: true });
    expect(result.sent()).toBe(2);
  });

  test(`Given a lookup that lags behind the PR the 500 opened (${forge.kind}), When the second create is refused as a duplicate, Then the PR is looked up again and reported`, async () => {
    // Lookups: before the create, after the 500 (still unlisted), after the refusal.
    const result = await create(
      forge,
      [EMPTY_500, replyError(forge.exists)],
      (_, lookups) => lookups > 2,
    );
    expect(result.code, JSON.stringify(result.doc)).toBe(0);
    expect(result.doc.data).toMatchObject({ number: 12, created: true });
    expect(result.sent()).toBe(2);
  });

  test(`Given a 500 every time and no PR (${forge.kind}), Then it stops after three creates with the status, the request id and that a rerun is safe`, async () => {
    const result = await create(forge, [EMPTY_500], () => false);
    expect(result.code).toBe(5);
    expect(result.sent()).toBe(3);
    expect(result.waited).toEqual([1000, 2000, 4000]);
    expect(result.doc.error).toContain("HTTP 500, request id AB12:34");
    expect(result.doc.unblock).toContain("so none is opened twice");
  });
}

test("Given a create that timed out and no PR found, Then it is looked up but never sent again", async () => {
  const result = await create(
    FORGES[0],
    [{ ...replyError(""), status: null, timedOut: true }],
    () => false,
  );
  expect(result.code).toBe(5);
  expect(result.sent()).toBe(1);
});

for (const forge of FORGES)
  for (const [what, drop] of [
    ["EOF", { stderr: 'Post "https://forge.example/api": EOF' }],
    ["a reset", { stderr: "read tcp 10.0.0.1:1->10.0.0.2:443: read: connection reset by peer" }],
    ["an answer cut short", { stderr: "unexpected EOF", http: { status: 201, headers: {} } }],
    [
      "a 201 without its body",
      { stderr: "unexpected end of JSON input", http: { status: 201, headers: {} } },
    ],
  ] as const) {
    test(`Given a create whose connection drops (${what}, ${forge.kind}) after the PR was opened, Then the PR is looked up and reported, and not sent again`, async () => {
      const result = await create(forge, [{ ...replyError(""), ...drop }], (sent) => sent > 0);
      expect(result.code, JSON.stringify(result.doc)).toBe(0);
      expect(result.doc.data).toMatchObject({ number: 12, created: true });
      expect(result.sent()).toBe(1);
    });

    test(`Given a create whose connection drops (${what}, ${forge.kind}) and no PR found, Then it is not sent again and a rerun is said to be safe`, async () => {
      const result = await create(forge, [{ ...replyError(""), ...drop }], () => false);
      expect(result.code).toBe(5);
      expect(result.sent()).toBe(1);
      expect(result.doc.unblock).toContain("so none is opened twice");
    });
  }

test("Given a create GitHub refuses with a 422 whose errors name only a field and a code, Then the message says which field and value it refused", async () => {
  const refused: CliRun = {
    ...replyError("gh: Validation Failed (HTTP 422)"),
    stdout: JSON.stringify({
      message: "Validation Failed",
      errors: [{ resource: "PullRequest", field: "base", code: "invalid" }],
    }),
  };
  const result = await create(FORGES[0], [refused], () => false);
  expect(result.code).toBe(3);
  expect(result.sent()).toBe(1);
  expect(result.doc.error).toContain("Validation Failed");
  expect(result.doc.error).toContain('base "main" is invalid');
});
