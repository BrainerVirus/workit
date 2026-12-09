import { describe, expect, test } from "bun:test";
import { createGitHubForge } from "@/packages/workit-core/src/forge/github";
import { createGitLabForge } from "@/packages/workit-core/src/forge/gitlab";
import { replayRunner, replyError } from "@/test/shared/helpers/forge-replay";

// #1133: the `workit/verdict` commit status, written and read through each
// forge's own status API.

const SHA = "0123456789abcdef0123456789abcdef01234567";
const STATUS = {
  context: "workit/verdict",
  state: "success",
  description: "verdict mx1 kind=review result=verified lane=full fresh",
} as const;

describe("GitHub commit statuses", () => {
  const forge = (routes: Parameters<typeof replayRunner>[0]) => {
    const runner = replayRunner(routes);
    return {
      runner,
      forge: createGitHubForge({ apiHost: "github.com", repo: "o/r", runner }),
    };
  };

  test("Given a status, When posted, Then it is POST repos/{repo}/statuses/{sha} with state, context and description", () => {
    const { runner, forge: github } = forge({ [`POST repos/o/r/statuses/${SHA}`]: "{}" });
    expect(github.setCommitStatus(SHA, STATUS)).toEqual({ ok: true, data: undefined });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      bin: "gh",
      method: "POST",
      endpoint: `repos/o/r/statuses/${SHA}`,
      pairs: [
        ["state", "success"],
        ["context", "workit/verdict"],
        ["description", STATUS.description],
      ],
    });
  });

  test("Given a token without commit status write, When posted, Then the forge's refusal comes back as a failure", () => {
    const { forge: github } = forge({
      [`POST repos/o/r/statuses/${SHA}`]: replyError(
        "gh: Resource not accessible by integration (HTTP 403)",
      ),
    });
    const result = github.setCommitStatus(SHA, STATUS);
    expect(result.ok).toBe(false);
  });

  test("Given statuses on a commit, When read, Then each comes back as context, state and description", () => {
    const { forge: github } = forge({
      [`GET repos/o/r/commits/${SHA}/statuses?per_page=100`]: JSON.stringify([
        { context: "workit/verdict", state: "success", description: STATUS.description },
        { context: "ci/x", state: "failure", description: null },
        { context: "odd", state: "neutral" },
      ]),
    });
    expect(github.commitStatuses(SHA)).toEqual({
      ok: true,
      data: [
        { context: "workit/verdict", state: "success", description: STATUS.description },
        { context: "ci/x", state: "failure", description: null },
      ],
    });
  });
});

describe("GitLab commit statuses", () => {
  const PROJECT = "projects/group%2Fproject";
  const forge = (routes: Parameters<typeof replayRunner>[0]) => {
    const runner = replayRunner(routes);
    return {
      runner,
      forge: createGitLabForge({ apiHost: "gitlab.com", repo: "group/project", runner }),
    };
  };

  test("Given a status, When posted, Then it is POST /projects/:id/statuses/:sha with the context as name", () => {
    const { runner, forge: gitlab } = forge({ [`POST ${PROJECT}/statuses/${SHA}`]: "{}" });
    expect(gitlab.setCommitStatus(SHA, STATUS)).toEqual({ ok: true, data: undefined });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      bin: "glab",
      method: "POST",
      endpoint: `${PROJECT}/statuses/${SHA}`,
      pairs: [
        ["state", "success"],
        ["name", "workit/verdict"],
        ["description", STATUS.description],
      ],
    });
  });

  test("Given a failure state, When posted, Then GitLab gets its own word for it (failed)", () => {
    const { runner, forge: gitlab } = forge({ [`POST ${PROJECT}/statuses/${SHA}`]: "{}" });
    gitlab.setCommitStatus(SHA, { ...STATUS, state: "failure" });
    expect(runner.calls[0].pairs[0]).toEqual(["state", "failed"]);
  });

  test("Given statuses on a commit, When read newest first, Then name maps to context and GitLab states to the interface's", () => {
    const { forge: gitlab } = forge({
      [`GET ${PROJECT}/repository/commits/${SHA}/statuses?order_by=id&sort=desc&per_page=100`]:
        JSON.stringify([
          { name: "workit/verdict", status: "success", description: STATUS.description },
          { name: "lint", status: "failed", description: null },
          { name: "deploy", status: "running" },
          { name: "odd", status: "manual" },
        ]),
    });
    expect(gitlab.commitStatuses(SHA)).toEqual({
      ok: true,
      data: [
        { context: "workit/verdict", state: "success", description: STATUS.description },
        { context: "lint", state: "failure", description: null },
        { context: "deploy", state: "pending", description: null },
      ],
    });
  });
});
