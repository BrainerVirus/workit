// Links of the catch-up (docs/specs/catch-up-panel.md): a point's pull request,
// or the release that brought it. Only from what Workit recorded, never read
// from an agent's words, and only to the forge that the repository's origin is on.
import type { CatchUp } from "./catch-up";
import { remoteKey } from "./core/remotes";
import { originUrl } from "./git/facts";
import { str, type StoredRow } from "./ledger";
import { callGit, whenAnswered } from "./git/run";

/** What the ledger last said of a PR; `url` as the forge gave it when the PR was opened. */
export type PrFact = {
  pr: number;
  branch: string | null;
  url: string | null;
  state: "open" | "merged" | "closed";
  checks: string | null;
};

/** The PRs that `rows` (oldest first) know. */
export const prFactsIn = (rows: readonly StoredRow[]): PrFact[] => {
  const facts = new Map<number, PrFact>();
  for (const row of rows) {
    if (row.pr === undefined || row.observer !== "workit_cli") continue;
    const merged =
      row.type === "pr.merged" || (row.type === "delivery.verified" && row.expect === "merged");
    if (!merged && row.type !== "pr.created" && row.type !== "pr.status") continue;
    const last = facts.get(row.pr);
    const state = merged ? "merged" : row.type === "pr.status" ? str(row.state) : "open";
    facts.set(row.pr, {
      pr: row.pr,
      branch: row.branch ?? last?.branch ?? null,
      url: str(row.url) ?? last?.url ?? null,
      state: state === "merged" || state === "closed" ? state : "open",
      checks: str(row.checks) ?? last?.checks ?? null,
    });
  }
  return [...facts.values()];
};

/** Without the brackets of what was masked in it. */
const WEB = /^https?:\/\/[^\s\\@\p{Cc}[\]]+$/iu;
/** The page of a PR: the repository's own page, and what stands between it and the number. */
const PR_PAGE = /^(.+?)(\/pull\/|\/-\/merge_requests\/)\d+\/?$/u;

export type Links = {
  /** What every link starts with; null: there is none. */
  forge: string | null;
  pr: (pr: number) => { url: string; fact: PrFact } | null;
  /** The newest PR of a branch. */
  branch: (branch: string | null) => number | null;
  /** The release that has a merged commit, the first one of those that are known. */
  releaseOf: (sha: string | null) => { tag: string; url: string } | null;
  release: (tag: string) => string | null;
};

const LIMIT_MS = 1000;
/** So far back a release is searched for a commit. */
const DEEP = 2000;

const commitsOf = (cwd: string, head: string): Set<string> => {
  const run = callGit(cwd, ["rev-list", `--max-count=${DEEP}`, head, "--"], {
    timeoutMs: LIMIT_MS,
    mayStop: true,
  });
  // Past the view's own limit no release is named.
  return new Set(!run.stopped && run.ok ? run.stdout.split("\n").filter(Boolean) : []);
};

export const readLinks = (cwd: string, { prs, done }: Pick<CatchUp, "prs" | "done">): Links => {
  const hostOf = (key: string | null): string | null => key?.split("/")[0] ?? null;
  const pages = prs.flatMap(({ url }) => {
    const [, home, way] = (url && WEB.test(url) && PR_PAGE.exec(url)) || [];
    return home ? [{ home, way }] : [];
  });
  const origin = pages.length ? whenAnswered(() => originUrl(cwd)) : null;
  const host = origin && hostOf(remoteKey(origin));
  const own = pages.filter(({ home }) => host && hostOf(remoteKey(home)) === host);
  const homes = new Set(own.map(({ home }) => home));
  // PRs of two repositories: only what was recorded whole says which one.
  const only = homes.size === 1 ? own[0] : null;
  const facts = new Map(prs.map((fact) => [fact.pr, fact]));
  const release = (tag: string): string | null =>
    only &&
    `${only.home}${only.way === "/pull/" ? "/releases/tag/" : "/-/releases/"}${encodeURIComponent(tag)}`;
  // The first release that has a commit is the one that brought it.
  const releases = done.released
    .filter(({ head }) => only !== null && /^[0-9a-f]{40,64}$/u.test(head ?? ""))
    .map(({ tag, head }) => ({ tag, head: head!, commits: null as Set<string> | null }));
  return {
    forge: own.length ? /^https?:\/\/[^/]+\//iu.exec(own[0].home)![0] : null,
    pr: (pr) => {
      const fact = facts.get(pr);
      if (!fact) return null;
      const home = fact.url && PR_PAGE.exec(fact.url)?.[1];
      if (home) return homes.has(home) ? { url: fact.url!, fact } : null;
      return only && !fact.url ? { url: `${only.home}${only.way}${pr}`, fact } : null;
    },
    branch: (branch) =>
      branch === null ? null : (prs.findLast((fact) => fact.branch === branch)?.pr ?? null),
    releaseOf: (sha) => {
      if (sha === null) return null;
      const found = releases.find((each) => (each.commits ??= commitsOf(cwd, each.head)).has(sha));
      return found ? { tag: found.tag, url: release(found.tag)! } : null;
    },
    release,
  };
};
