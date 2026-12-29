// Forge queries for `workit gc --remote` (#1198): repository default branch,
// protected branches, open PR/MR bases & heads, and batched per-branch PR/MR
// lookups with author and same-repo (non-fork) metadata for GitHub and GitLab.
import type { RemoteBranchForge, RemoteBranchPr, RemoteRepoState } from "../core/cleanup";
import { apiJson, FORGE_TIMEOUTS } from "./exec";
import type { ResolvedForge } from "./resolve";
import { failure, success, type ForgeResult, type PrState } from "./types";

const MAX_PAGES = 10;
const PER_PAGE = 100;
const PRS_PER_BRANCH = 50;
const BATCH_SIZE = 40;

const prStateOf = (state: string): PrState => {
  const value = state.toLowerCase();
  return value === "merged" ? "merged" : value === "closed" ? "closed" : "open";
};

type GqlOpenPrs = {
  data?: {
    repository?: {
      defaultBranchRef?: { name?: string | null } | null;
      pullRequests?: {
        pageInfo?: { hasNextPage: boolean; endCursor: string | null };
        nodes?: Array<{
          baseRefName?: string;
          headRefName?: string;
          isCrossRepository?: boolean;
        }>;
      };
    } | null;
  };
  errors?: Array<{ message?: string }>;
};

const GITHUB_OPEN_PRS_QUERY =
  "query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { defaultBranchRef { name } pullRequests(states: OPEN, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { baseRefName headRefName isCrossRepository } } } }";

type RemotePrNode = {
  number: number | string;
  state: string;
  base: string;
  headSha: string | null;
  /** GitHub: true when head repo differs from base repo (a fork). */
  isCrossRepository?: boolean;
  /** GitHub: head repository `owner/name`. */
  headRepository?: { nameWithOwner?: string | null } | null;
  /** GitHub: author login; GitLab: author username. */
  author?: { login?: string | null; username?: string | null } | null;
  /** GitLab: source and target project ids. */
  sourceProjectId?: number | null;
  targetProjectId?: number | null;
};

type RemotePrList = { pageInfo: { hasNextPage: boolean }; nodes: RemotePrNode[] };
type RemotePrLists = {
  data?: { repo?: Record<string, RemotePrList | undefined> | null };
  errors?: Array<{ message?: string }>;
};

const remotePrListQuery = (kind: ResolvedForge["forge"]["kind"], count: number): string => {
  const heads = Array.from({ length: count }, (_, index) => index);
  const vars = heads.map((index) => `$h${index}: String!`).join(", ");
  const list = (index: number): string =>
    kind === "github"
      ? `b${index}: pullRequests(headRefName: $h${index}, first: ${PRS_PER_BRANCH}, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { number state base: baseRefName headSha: headRefOid isCrossRepository headRepository { nameWithOwner } author { login } } }`
      : `b${index}: mergeRequests(sourceBranches: [$h${index}], first: ${PRS_PER_BRANCH}, sort: CREATED_DESC) { pageInfo { hasNextPage } nodes { number: iid state base: targetBranch headSha: diffHeadSha sourceProjectId targetProjectId author { username } } }`;
  const lists = heads.map(list).join(" ");
  return kind === "github"
    ? `query($owner: String!, $name: String!, ${vars}) { repo: repository(owner: $owner, name: $name) { ${lists} } }`
    : `query($path: ID!, ${vars}) { repo: project(fullPath: $path) { ${lists} } }`;
};

function githubRepoState(
  resolved: ResolvedForge,
  targetRepo: string,
  viewer: string | null,
): ForgeResult<RemoteRepoState> {
  const { apiHost } = resolved.forge;
  const [owner, name] = targetRepo.split("/");
  let defaultBranch: string | null = null;
  const openBaseBranches = new Set<string>();
  const openHeadBranches = new Set<string>();
  let after: string | null = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args: string[] = [
      "api",
      "graphql",
      "-f",
      `query=${GITHUB_OPEN_PRS_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      ...(after ? ["-f", `after=${after}`] : []),
    ];
    const answer: ForgeResult<GqlOpenPrs> = apiJson<GqlOpenPrs>(
      resolved.runner,
      "gh",
      apiHost,
      args,
      `open pull requests of ${targetRepo}`,
      FORGE_TIMEOUTS.api,
      { graphql: true },
    );
    if (!answer.ok) return answer;
    const repo = answer.data.data?.repository;
    if (answer.data.errors?.length || !repo)
      return failure(
        "failed",
        `open pull requests of ${targetRepo}: ${answer.data.errors?.[0]?.message ?? "no answer"}`,
      );
    if (defaultBranch === null && repo.defaultBranchRef?.name)
      defaultBranch = repo.defaultBranchRef.name;
    const prs = repo.pullRequests;
    if (!prs?.pageInfo || !Array.isArray(prs.nodes))
      return failure("failed", `open pull requests of ${targetRepo}: incomplete GraphQL response`);
    for (const node of prs.nodes) {
      if (node.baseRefName) openBaseBranches.add(node.baseRefName);
      if (node.headRefName && node.isCrossRepository === false)
        openHeadBranches.add(node.headRefName);
    }
    if (!prs.pageInfo.hasNextPage) {
      after = null;
      break;
    }
    const nextCursor: string | null = prs.pageInfo.endCursor ?? null;
    if (!nextCursor)
      return failure("failed", `open pull requests of ${targetRepo}: missing pagination cursor`);
    after = nextCursor;
  }
  if (after !== null)
    return failure(
      "failed",
      `open pull requests of ${targetRepo} exceeded the page cap; cannot verify open base branches`,
    );

  const protectedBranches = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = apiJson<Array<{ name?: string; protected?: boolean }>>(
      resolved.runner,
      "gh",
      apiHost,
      ["api", `repos/${targetRepo}/branches?protected=true&per_page=${PER_PAGE}&page=${page}`],
      `protected branches of ${targetRepo}`,
      FORGE_TIMEOUTS.api,
    );
    if (!answer.ok) return answer;
    if (!Array.isArray(answer.data))
      return failure("failed", `protected branches of ${targetRepo}: expected a list`);
    for (const branch of answer.data)
      if (typeof branch.name === "string" && branch.protected !== false)
        protectedBranches.add(branch.name);
    if (answer.data.length < PER_PAGE)
      return success({
        defaultBranch,
        protectedBranches,
        openBaseBranches,
        openHeadBranches,
        viewer,
      });
  }
  return failure(
    "failed",
    `protected branches of ${targetRepo} exceeded the page cap; cannot verify branch protection`,
  );
}

function gitlabRepoState(
  resolved: ResolvedForge,
  targetRepo: string,
  viewer: string | null,
): ForgeResult<RemoteRepoState> {
  const { apiHost } = resolved.forge;
  const project = `projects/${encodeURIComponent(targetRepo)}`;
  let defaultBranch: string | null = null;
  const protectedBranches = new Set<string>();

  let branchesComplete = false;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = apiJson<Array<{ name?: string; default?: boolean; protected?: boolean }>>(
      resolved.runner,
      "glab",
      apiHost,
      ["api", `${project}/repository/branches?per_page=${PER_PAGE}&page=${page}`],
      `branches of ${targetRepo}`,
      FORGE_TIMEOUTS.api,
    );
    if (!answer.ok) return answer;
    if (!Array.isArray(answer.data))
      return failure("failed", `branches of ${targetRepo}: expected a list`);
    for (const branch of answer.data) {
      if (typeof branch.name !== "string") continue;
      if (branch.default) defaultBranch = branch.name;
      if (branch.protected) protectedBranches.add(branch.name);
    }
    if (answer.data.length < PER_PAGE) {
      branchesComplete = true;
      break;
    }
  }
  if (!branchesComplete)
    return failure(
      "failed",
      `branches of ${targetRepo} exceeded the page cap; cannot verify branch protection`,
    );

  const openBaseBranches = new Set<string>();
  const openHeadBranches = new Set<string>();
  let mrsComplete = false;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = apiJson<
      Array<{
        target_branch?: string;
        source_branch?: string;
        source_project_id?: number;
        target_project_id?: number;
      }>
    >(
      resolved.runner,
      "glab",
      apiHost,
      ["api", `${project}/merge_requests?state=opened&per_page=${PER_PAGE}&page=${page}`],
      `open merge requests of ${targetRepo}`,
      FORGE_TIMEOUTS.api,
    );
    if (!answer.ok) return answer;
    if (!Array.isArray(answer.data))
      return failure("failed", `open merge requests of ${targetRepo}: expected a list`);
    for (const mr of answer.data) {
      if (mr.target_branch) openBaseBranches.add(mr.target_branch);
      if (
        mr.source_branch &&
        typeof mr.source_project_id === "number" &&
        mr.source_project_id === mr.target_project_id
      )
        openHeadBranches.add(mr.source_branch);
    }
    if (answer.data.length < PER_PAGE) {
      mrsComplete = true;
      break;
    }
  }
  if (!mrsComplete)
    return failure(
      "failed",
      `open merge requests of ${targetRepo} exceeded the page cap; cannot verify open target branches`,
    );

  return success({
    defaultBranch,
    protectedBranches,
    openBaseBranches,
    openHeadBranches,
    viewer,
  });
}

function listRemoteBranchPrs(
  resolved: ResolvedForge,
  targetRepo: string,
  names: readonly string[],
): ForgeResult<Map<string, RemoteBranchPr[] | "truncated">> {
  const { kind, apiHost } = resolved.forge;
  const [owner, name] = targetRepo.split("/");
  const targetLower = targetRepo.toLowerCase();
  const out = new Map<string, RemoteBranchPr[] | "truncated">();

  for (let offset = 0; offset < names.length; offset += BATCH_SIZE) {
    const chunk = names.slice(offset, offset + BATCH_SIZE);
    const what = `pull requests of ${chunk.length} remote branches`;
    const fields = [
      ...(kind === "github" ? [`owner=${owner}`, `name=${name}`] : [`path=${targetRepo}`]),
      ...chunk.map((head, index) => `h${index}=${head}`),
    ];
    const answer = apiJson<RemotePrLists>(
      resolved.runner,
      kind === "github" ? "gh" : "glab",
      apiHost,
      [
        "api",
        "graphql",
        "-f",
        `query=${remotePrListQuery(kind, chunk.length)}`,
        ...fields.flatMap((field) => ["-f", field]),
      ],
      what,
      FORGE_TIMEOUTS.api,
      { graphql: true },
    );
    if (!answer.ok) return answer;
    const lists = answer.data.data?.repo;
    if (answer.data.errors?.length || !lists)
      return failure("failed", `${what}: ${answer.data.errors?.[0]?.message ?? "no answer"}`);

    for (const [index, head] of chunk.entries()) {
      const list = lists[`b${index}`];
      if (!list?.pageInfo || !Array.isArray(list.nodes)) continue;
      out.set(
        head,
        list.pageInfo.hasNextPage
          ? "truncated"
          : list.nodes.map((node) => {
              const sameRepo =
                kind === "github"
                  ? node.isCrossRepository === false &&
                    node.headRepository?.nameWithOwner?.toLowerCase() === targetLower
                  : typeof node.sourceProjectId === "number" &&
                    typeof node.targetProjectId === "number" &&
                    node.sourceProjectId === node.targetProjectId;
              const author =
                kind === "github" ? (node.author?.login ?? null) : (node.author?.username ?? null);
              return {
                number: Number(node.number),
                state: prStateOf(node.state),
                base: node.base,
                headSha: node.headSha,
                author,
                sameRepo,
              };
            }),
      );
    }
  }
  return success(out);
}

/** Build the forge reader for `workit gc --remote` (#1198). */
export function createRemoteBranchForge(
  resolved: ResolvedForge,
  viewer: string | null,
  targetRepo: string = resolved.forge.repo,
): RemoteBranchForge {
  return {
    repoState: () =>
      resolved.forge.kind === "github"
        ? githubRepoState(resolved, targetRepo, viewer)
        : gitlabRepoState(resolved, targetRepo, viewer),
    listPrs: (names) => listRemoteBranchPrs(resolved, targetRepo, names),
  };
}
