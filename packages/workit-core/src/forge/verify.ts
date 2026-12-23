// `workit verify-delivery` (design §2.1 S11): did the requested endpoint really
// happen? Each answer is an observation of the remote, never of local state:
// a local commit does not prove a push, a push does not prove a PR, and a
// "merged" claim needs the forge to say so.
//
//   pushed    the push remote's branch tip equals the expected SHA (ls-remote)
//   pr        the PR/MR exists, is open or merged, and its head is that SHA
//   merged    the forge reports the PR/MR merged; when workit merged it, the
//             recorded merge commit is reachable from the base's remote tip;
//             a base that already landed elsewhere (a squash-merged stack
//             parent) must have carried the change on to that trunk
//   released  the tag exists on the remote (pointing at --sha when given),
//             and the npm version is published (gitHead == the tag's commit);
//             with --published, the forge release of the tag is published
//             (a draft does not count)
//
// Read-only on the repository (fetches by object id move no ref). A delivered
// answer is appended to the ledger as an observed `delivery.verified` row.
import { spawnSync } from "node:child_process";
import { findExecutable } from "./exec";
import {
  aheadBehind,
  currentBranch,
  fetchRefs,
  hasCommit,
  pushRemoteName,
  pushUrl,
  redactRemote,
  remoteNames,
  remoteRefTip,
  resolveRef,
} from "../git/rev";
import { appendObserved, readLedger, type LedgerActor } from "../ledger";
import { landedBranch, type LandedBranch } from "./merge-gate-merged-base";
import { selectPr, titleField } from "./report";
import type { ResolvedForge } from "./resolve";
import { redactText } from "./redact";
import { failure, success, type ForgeResult } from "./types";

export type DeliveryEndpoint = "pushed" | "pr" | "merged" | "released";

export type Observation = {
  kind:
    | "remote_tip"
    | "pr_state"
    | "pr_head"
    | "merge_on_base"
    | "merge_on_trunk"
    | "tag"
    | "npm_version"
    | "npm_git_head"
    | "forge_release";
  expected: string | null;
  observed: string | null;
  ok: boolean;
  note?: string;
};

export type DeliveryReport = {
  expect: DeliveryEndpoint;
  branch: string | null;
  sha: string | null;
  pr: number | null;
  /** merged: the branch the change must reach (the base, or where the base landed). */
  trunk?: string;
  delivered: boolean;
  observations: Observation[];
  recorded?: { id: string } | { error: string };
};

/** Runs `npm view …` (injected in tests). */
export type NpmRunner = (args: readonly string[]) => {
  status: number | null;
  stdout: string;
  stderr: string;
};

// npm package names (URL-safe, optional @scope/) and semver.
// Both are checked before npm runs, so no argument can carry shell syntax.
// Upper case is accepted: legacy packages (published before the lower-case
// rule) are still installable, and this only looks them up.
const NPM_NAME = /^(?:@[A-Za-z0-9~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9~][A-Za-z0-9-._~]*$/u;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SAFE_ARG = /^[0-9A-Za-z@/._~+-]+$/u;

export const systemNpm: NpmRunner = (args) => {
  // Windows ships npm as npm.cmd, which only runs through cmd.exe. Every
  // argument is a fixed word or a validated name@semver (SAFE_ARG), so the
  // shell has nothing to interpret; anything else is refused before spawning.
  if (!args.every((arg) => SAFE_ARG.test(arg)))
    return { status: 2, stdout: "", stderr: "refused: unsafe npm argument" };
  const options = {
    encoding: "utf8" as const,
    timeout: 30_000,
    killSignal: "SIGKILL" as const,
    env: { ...process.env, NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false" },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
  };
  // On Windows one pre-validated command string goes to cmd (no args array
  // with shell: true, which is deprecated as DEP0190).
  const found = process.platform === "win32" ? findExecutable("npm.cmd", process.env) : null;
  // A path cmd would expand (%VAR%, !VAR!, ^, ") falls back to PATH lookup.
  const npmCmd = found && !/["%!^]/u.test(found) ? `"${found}"` : "npm.cmd";
  const result =
    process.platform === "win32"
      ? spawnSync(`${npmCmd} ${args.join(" ")}`, { ...options, shell: true })
      : spawnSync("npm", [...args], options);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "(absent)");

function finish(
  cwd: string,
  report: Omit<DeliveryReport, "delivered">,
  actor: LedgerActor,
  /** What the row keeps beside the report (a merged PR's title). */
  extra: { title?: string } = {},
): DeliveryReport {
  const delivered =
    report.observations.length > 0 && report.observations.every((entry) => entry.ok);
  const out: DeliveryReport = { ...report, delivered };
  if (delivered) {
    const row = appendObserved(cwd, {
      type: "delivery.verified",
      actor,
      branch: report.branch,
      head: report.sha,
      ...(report.pr === null ? {} : { pr: report.pr }),
      expect: report.expect,
      ...extra,
      observations: report.observations.map((entry) => ({
        kind: entry.kind,
        observed: entry.observed,
      })),
    });
    out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  }
  return out;
}

/** The pushed-branch observation: remote tip vs the expected (default: local) SHA. */
export function verifyPushed(
  cwd: string,
  input: { branch?: string | null; sha?: string | null; actor: LedgerActor },
): ForgeResult<DeliveryReport> {
  const branch = input.branch ?? currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; pass --branch <name>");
  const sha = input.sha ?? resolveRef(cwd, `refs/heads/${branch}`);
  if (!sha) return failure("not_found", `branch ${branch} has no local commit; pass --sha <sha>`);
  const remote = pushRemoteName(cwd, branch);
  if (!remote) return failure("not_found", "no push remote is configured for this branch");
  const url = pushUrl(cwd, remote);
  if (!url) return failure("blocked", `remote "${remote}" has no single push URL`);
  const tip = remoteRefTip(cwd, url, `refs/heads/${branch}`);
  if (!tip.ok) return failure(tip.code, tip.error);
  const observation: Observation = {
    kind: "remote_tip",
    expected: sha,
    observed: tip.sha,
    ok: tip.sha !== null && tip.sha.startsWith(sha),
  };
  if (!observation.ok) {
    const counts = tip.sha && hasCommit(cwd, tip.sha) ? aheadBehind(cwd, tip.sha, sha) : null;
    observation.note =
      tip.sha === null
        ? `${branch} does not exist on ${redactRemote(url)}: nothing was pushed`
        : counts
          ? `${counts.ahead} local commit(s) not on ${remote}/${branch}${counts.behind ? `, ${counts.behind} remote commit(s) not local` : ""}`
          : `${remote}/${branch} is at ${short(tip.sha)}, expected ${short(sha)}`;
  }
  return success(
    finish(
      cwd,
      { expect: "pushed", branch, sha, pr: null, observations: [observation] },
      input.actor,
    ),
  );
}

/** The PR/MR exists, is open or merged, and its head is the expected SHA. */
export function verifyPr(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr?: number | null; branch?: string | null; sha?: string | null; actor: LedgerActor },
): ForgeResult<DeliveryReport> {
  const number = selectPr(cwd, resolved, { pr: input.pr ?? null, branch: input.branch ?? null });
  if (!number.ok) {
    if (number.code !== "not_found") return number;
    const branch = input.branch ?? currentBranch(cwd);
    return success(
      finish(
        cwd,
        {
          expect: "pr",
          branch,
          sha: input.sha ?? null,
          pr: null,
          observations: [
            { kind: "pr_state", expected: "open", observed: null, ok: false, note: number.error },
          ],
        },
        input.actor,
      ),
    );
  }
  const status = resolved.forge.prStatus(number.data);
  if (!status.ok) return status;
  const pr = status.data;
  const sha = input.sha ?? resolveRef(cwd, `refs/heads/${pr.head.branch}`) ?? pr.head.sha;
  const observations: Observation[] = [
    { kind: "pr_state", expected: "open|merged", observed: pr.state, ok: pr.state !== "closed" },
    {
      kind: "pr_head",
      expected: sha,
      observed: pr.head.sha,
      ok: pr.head.sha.startsWith(sha),
      ...(pr.head.sha.startsWith(sha)
        ? {}
        : { note: `the PR head is ${short(pr.head.sha)}; push ${short(sha)} (workit git push)` }),
    },
  ];
  return success(
    finish(
      cwd,
      { expect: "pr", branch: pr.head.branch, sha, pr: pr.number, observations },
      input.actor,
    ),
  );
}

/** `sha` is in the history of the remote tip `tip` (both fetched by id when missing). */
function reachable(cwd: string, remote: string, sha: string, tip: string): boolean | null {
  for (const id of [sha, tip]) if (!hasCommit(cwd, id)) fetchRefs(cwd, remote, [id]);
  if (!hasCommit(cwd, sha) || !hasCommit(cwd, tip)) return null;
  const counts = aheadBehind(cwd, tip, sha);
  return counts === null ? null : counts.ahead === 0;
}

/**
 * The base already landed on `landed.into` (#752): the change (its merge
 * commit, else its head) is delivered only when that trunk has it, directly or
 * through the head the base landed with.
 */
function trunkObservation(
  cwd: string,
  resolved: ResolvedForge,
  base: string,
  landed: LandedBranch,
  change: string,
): ForgeResult<Observation> {
  const trunk = landed.into;
  const tip = remoteRefTip(cwd, resolved.baseRemote, `refs/heads/${trunk}`);
  if (!tip.ok) return failure(tip.code, tip.error);
  const noun = resolved.forge.kind === "github" ? "PR #" : "MR !";
  const landedOn = `${base} already landed on ${trunk} (${noun}${landed.pr})`;
  if (!tip.sha)
    return success({
      kind: "merge_on_trunk",
      expected: change,
      observed: null,
      ok: false,
      note: `${landedOn}, and ${trunk} does not exist on the remote`,
    });
  const onTrunk =
    reachable(cwd, resolved.baseRemote, change, tip.sha) ||
    reachable(cwd, resolved.baseRemote, change, landed.head);
  return success({
    kind: "merge_on_trunk",
    expected: change,
    observed: tip.sha,
    ok: onTrunk === true,
    ...(onTrunk === true
      ? {}
      : {
          note:
            onTrunk === null
              ? `${landedOn}; ${short(change)} or the ${trunk} tip could not be fetched`
              : `${landedOn}; ${short(change)} is not reachable from ${trunk}`,
        }),
  });
}

/**
 * The forge reports the PR/MR merged, a recorded merge commit is on the
 * base, and a base that already landed carried it on to its trunk.
 */
export function verifyMerged(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr?: number | null; branch?: string | null; actor: LedgerActor },
): ForgeResult<DeliveryReport> {
  const number = selectPr(cwd, resolved, { pr: input.pr ?? null, branch: input.branch ?? null });
  if (!number.ok) return number;
  const status = resolved.forge.prStatus(number.data);
  if (!status.ok) return status;
  const pr = status.data;
  const observations: Observation[] = [
    { kind: "pr_state", expected: "merged", observed: pr.state, ok: pr.state === "merged" },
  ];
  let trunk = pr.base;
  if (pr.state === "merged") {
    const ledger = readLedger(cwd);
    const row = ledger.ok
      ? ledger.value.rows.findLast(
          (entry) =>
            entry.type === "pr.merged" && entry.pr === pr.number && entry.observer === "workit_cli",
        )
      : undefined;
    const mergeSha = typeof row?.mergeSha === "string" ? row.mergeSha : null;
    if (mergeSha) {
      const tip = remoteRefTip(cwd, resolved.baseRemote, `refs/heads/${pr.base}`);
      if (!tip.ok) return failure(tip.code, tip.error);
      let onBase = false;
      let note: string | undefined;
      if (tip.sha) {
        for (const sha of [mergeSha, tip.sha])
          if (!hasCommit(cwd, sha)) fetchRefs(cwd, resolved.baseRemote, [sha]);
        const counts =
          hasCommit(cwd, mergeSha) && hasCommit(cwd, tip.sha)
            ? aheadBehind(cwd, tip.sha, mergeSha)
            : null;
        onBase = counts !== null && counts.ahead === 0;
        if (!counts) note = "the merge commit or the base tip could not be fetched";
      } else note = `${pr.base} does not exist on the remote`;
      observations.push({
        kind: "merge_on_base",
        expected: mergeSha,
        observed: tip.sha,
        ok: onBase,
        ...(note
          ? { note }
          : onBase
            ? {}
            : { note: `${short(mergeSha)} is not reachable from ${pr.base}` }),
      });
    }
    const landed = landedBranch(cwd, resolved, pr.base);
    if (!landed.ok)
      observations.push({
        kind: "merge_on_trunk",
        expected: null,
        observed: null,
        ok: false,
        note: `cannot tell whether ${pr.base} already landed elsewhere: ${landed.error}`,
      });
    else if (landed.data) {
      trunk = landed.data.into;
      const observed = trunkObservation(
        cwd,
        resolved,
        pr.base,
        landed.data,
        mergeSha ?? pr.head.sha,
      );
      if (!observed.ok) return observed;
      observations.push(observed.data);
    }
  }
  return success(
    finish(
      cwd,
      {
        expect: "merged",
        branch: pr.head.branch,
        sha: pr.head.sha,
        pr: pr.number,
        trunk,
        observations,
      },
      input.actor,
      titleField(pr.title),
    ),
  );
}

/** `@scope/name@1.2.3` → name + version (version may be absent). */
/**
 * `@scope/name@1.2.3` → name + version (version may be absent). Null unless
 * the name follows npm's naming rules and the version is exact semver.
 */
export function parsePackageSpec(spec: string): { name: string; version: string | null } | null {
  const value = spec.trim();
  const at = value.lastIndexOf("@");
  const name = at > 0 ? value.slice(0, at) : value;
  const version = at > 0 ? value.slice(at + 1) : null;
  if (!name || name.length > 214 || !NPM_NAME.test(name)) return null;
  if (version !== null && !SEMVER.test(version)) return null;
  return { name, version };
}

type NpmView = { version?: unknown; gitHead?: unknown };

const npmView = (stdout: string): NpmView | null => {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const value = Array.isArray(parsed) ? parsed.at(-1) : parsed;
    return value && typeof value === "object" ? (value as NpmView) : null;
  } catch {
    return null;
  }
};

export function verifyReleased(
  cwd: string,
  input: {
    tag?: string | null;
    pkg?: string | null;
    sha?: string | null;
    /** The remote the tag was pushed to; default origin, else the push remote. */
    remote?: string | null;
    /** `--published` (#1011): reads the tag's forge release by tag; null when the forge has none. */
    release?: ((tag: string) => ForgeResult<{ url: string | null; draft: boolean } | null>) | null;
    actor: LedgerActor;
  },
  npm: NpmRunner = systemNpm,
): ForgeResult<DeliveryReport> {
  if (!input.tag && !input.pkg)
    return failure("invalid_input", "released needs --tag <tag> and/or --package <name[@version]>");
  if (input.release && !input.tag)
    return failure("invalid_input", "--published needs --tag <tag>: it reads the tag's release");
  if (input.tag && (input.tag.startsWith("-") || !/^[0-9A-Za-z._/+@-]+$/u.test(input.tag)))
    return failure("invalid_input", "--tag must be a plain tag name");
  const observations: Observation[] = [];
  let tagSha: string | null = null;
  if (input.tag) {
    const remote =
      input.remote ?? (remoteNames(cwd).includes("origin") ? "origin" : pushRemoteName(cwd));
    if (!remote) return failure("not_found", "no remote is configured");
    const tip = remoteRefTip(cwd, remote, `refs/tags/${input.tag}`);
    if (!tip.ok) return failure(tip.code, tip.error);
    tagSha = tip.sha;
    const expected = input.sha ?? null;
    observations.push({
      kind: "tag",
      expected: expected ?? input.tag,
      observed: tip.sha,
      ok: tip.sha !== null && (expected === null || tip.sha.startsWith(expected)),
      ...(tip.sha === null ? { note: `tag ${input.tag} is not on ${remote}` } : {}),
    });
    if (input.release) {
      const read = input.release(input.tag);
      if (!read.ok)
        return failure(
          "unavailable",
          `the forge release ${input.tag} could not be read: ${read.error}`,
          read.unblock,
        );
      const published = read.data !== null && !read.data.draft;
      observations.push({
        kind: "forge_release",
        expected: `published release ${input.tag}`,
        observed: read.data ? (read.data.draft ? "draft" : (read.data.url ?? input.tag)) : null,
        ok: published,
        ...(published
          ? {}
          : { note: `no published release ${input.tag} (a draft does not count)` }),
      });
    }
  }
  if (input.pkg) {
    const spec = parsePackageSpec(input.pkg);
    if (!spec)
      return failure(
        "invalid_input",
        "--package must be an npm package name, optionally @<semver> (e.g. @scope/pkg@1.2.3)",
      );
    const version = spec.version ?? (input.tag ? input.tag.replace(/^v(?=\d)/u, "") : null);
    if (!version)
      return failure("invalid_input", "--package needs a version (<name>@<version>) or --tag");
    if (!SEMVER.test(version))
      return failure(
        "invalid_input",
        `${version} (from --tag) is not a semver version; pass <name>@<version>`,
      );
    const viewed = npm(["view", `${spec.name}@${version}`, "version", "gitHead", "--json"]);
    if (
      viewed.status !== 0 &&
      !/E404|404 Not Found|is not in this registry|No match found/iu.test(viewed.stderr)
    )
      return failure(
        "unavailable",
        `npm view ${spec.name}@${version} failed: ${redactText(viewed.stderr).trim().split("\n")[0]?.slice(0, 200) ?? ""}`,
      );
    const observed = viewed.status === 0 ? npmView(viewed.stdout) : null;
    const observedVersion = typeof observed?.version === "string" ? observed.version : null;
    observations.push({
      kind: "npm_version",
      expected: `${spec.name}@${version}`,
      observed: observedVersion ? `${spec.name}@${observedVersion}` : null,
      ok: observedVersion === version,
      ...(observedVersion === version ? {} : { note: `${spec.name}@${version} is not published` }),
    });
    // A commit expectation (the tag's commit, else --sha) must be proven by
    // the published gitHead; a package without one is unverifiable, not ok.
    const gitHead = typeof observed?.gitHead === "string" ? observed.gitHead : null;
    const commit = tagSha ?? input.sha ?? null;
    if (commit && observedVersion === version)
      observations.push({
        kind: "npm_git_head",
        expected: commit,
        observed: gitHead,
        ok: gitHead !== null && gitHead.startsWith(commit),
        ...(gitHead === null
          ? { note: `unverified: ${spec.name}@${version} was published without a gitHead` }
          : gitHead.startsWith(commit)
            ? {}
            : { note: `${spec.name}@${version} was published from ${short(gitHead)}` }),
      });
  }
  return success(
    finish(
      cwd,
      {
        expect: "released",
        branch: null,
        sha: tagSha ?? input.sha ?? null,
        pr: null,
        observations,
      },
      input.actor,
    ),
  );
}
