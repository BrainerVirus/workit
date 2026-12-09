import { describe, expect, test } from "bun:test";
import { createGitHubForge } from "@/packages/workit-core/src/forge/github";
import { createGitLabForge } from "@/packages/workit-core/src/forge/gitlab";
import { replayRunner, replyError } from "@/test/shared/helpers/forge-replay";

// #1133: the `workit/verdict` commit status, written and read through
// GitHub's status API. GitLab gets none: a status there is a job in an
// external stage, a new pipeline when none exists.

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
    expect(github.setCommitStatus?.(SHA, STATUS)).toEqual({ ok: true, data: undefined });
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
    expect(github.setCommitStatus?.(SHA, STATUS)?.ok).toBe(false);
  });

  test("Given statuses on a commit, When read, Then each comes back as context, state and description", () => {
    const { forge: github } = forge({
      [`GET repos/o/r/commits/${SHA}/statuses?per_page=100`]: JSON.stringify([
        { context: "workit/verdict", state: "success", description: STATUS.description },
        { context: "ci/x", state: "failure", description: null },
        { context: "odd", state: "neutral" },
      ]),
    });
    expect(github.commitStatuses?.(SHA)).toEqual({
      ok: true,
      data: [
        { context: "workit/verdict", state: "success", description: STATUS.description },
        { context: "ci/x", state: "failure", description: null },
      ],
    });
  });
});

test("Given the GitLab adapter, Then it has no commit status methods, so pr merge posts none there (its status API adds external pipeline jobs)", () => {
  const runner = replayRunner({});
  const gitlab = createGitLabForge({ apiHost: "gitlab.com", repo: "group/project", runner });
  expect(gitlab.setCommitStatus).toBeUndefined();
  expect(gitlab.commitStatuses).toBeUndefined();
});
