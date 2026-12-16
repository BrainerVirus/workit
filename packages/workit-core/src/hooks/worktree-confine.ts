// Worktree confinement for implementer subagents (#310). Without host
// worktree isolation (Claude Code's refused every command it could not
// verify, `workit git` included), the lead makes the implementer's worktree
// with `workit fanout worktree create` and Workit's own hooks keep the
// implementer in it:
//
// - binding: the first edit or mutating git command an implementer makes
//   inside a worktree that `workit fanout worktree create` made (its admin
//   dir holds the fanout token) binds that agent to it, in
//   `<state dir>/worktree-bind/<session+agent>.json`, with a ledger row;
// - after binding, an edit or mutating git command outside that worktree is
//   denied naming it; the host's temp dir stays writable;
// - before binding (ruling: the safe default), an edit outside every Workit
//   worktree is denied too, so an implementer never edits the lead's checkout;
// - always, what the lead owns is denied: worktree, ref and config changes
//   (`git worktree add|remove`, `branch -D`, `update-ref`, a delete push…)
//   and `workit fanout plan|worktree`.
//
// An agent the host isolated itself (a real linked worktree at Claude Code's
// `<repo>/.claude/worktrees/agent-<id>`) is left to the host. Reads only the
// filesystem; fails open on any error.
//
// A verifier or reviewer (a judge, #790) writes only in a scratch dir:
// `.workit-scratch/` at the root of a checkout of the judged repository, the
// candidate worktree's included (any repository's Workit worktree too), a
// scratch git repository made inside it, and a temp dir named for its host
// session (Claude Code's session scratchpad). Every other write target is
// denied naming the scratch dir, and so is an unquoted heredoc whose body runs
// a command substitution (the 2026-11-10 incident).
//
// Both judge only a target Workit is sure of (#1048): one built from a
// variable or a directory change it cannot resolve (`$OUT`, `eval`, `cd -`),
// or the directory an opaque writer runs in (an inline script, a `-c` shell),
// passes silently. The agent makes mistakes; it is not an adversary. A judge's
// path built from a variable the command never sets is the exception (#1171):
// it is denied naming the variable, as the judge writes only in scratch.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../core/logger";
import { appendHookObserved } from "../ledger";
import type { HookDecision, HookInput } from "./protocol";
import { inWorkitWorkspace, rawInvocations, skipWorkitGlobals, workitInvocations } from "./raw-git";
import { effectsOf } from "./shell-effects";
import { segmentsOf, type ShellDialect } from "./shell-words";
import {
  configWrites,
  OPAQUE_TARGET,
  placeholdersOf,
  shellMutationTargets,
  UNKNOWN_DIR,
  UNKNOWN_VAR,
} from "./write-gate";

/** Written by `workit fanout worktree create` into git's admin dir for the worktree. */
export const FANOUT_TOKEN_FILE = "workit-fanout-token";

const NONE: HookDecision = { kind: "none" };
const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";

/** The real path of absolute, normalized `file`'s nearest existing ancestor, plus the rest. */
const realOf = (file: string): string => {
  let rest = "";
  for (let dir = file; ; dir = path.dirname(dir)) {
    try {
      return path.join(fs.realpathSync.native(dir), rest);
    } catch {
      if (path.dirname(dir) === dir) return file;
      rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
    }
  }
};

/**
 * Where a write to `file` lands: walked one component at a time as the OS
 * does, following each symlink (a dangling one too) before a later `..`
 * applies, so `link/../y` is judged beside the link's target. Parts that do
 * not exist yet are kept as spelled.
 */
const canonical = (file: string, hops = { chain: 40, total: 1000 }): string => {
  const start = path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
  const { root } = path.parse(start);
  let at = root;
  let missing = false;
  for (const part of start.slice(root.length).split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    let link: string | null = null;
    if (!missing)
      try {
        link = fs.readlinkSync(next);
      } catch (error) {
        missing = (error as NodeJS.ErrnoException).code !== "EINVAL";
      }
    // A chain of links is capped at 40 like the OS's; the total bounds cycles through real dirs.
    if (link === null) {
      at = next;
      hops.chain = 40;
    } else if (hops.chain-- > 0 && hops.total-- > 0)
      at = canonical(path.isAbsolute(link) ? link : `${at}${path.sep}${link}`, hops);
    else return path.resolve(file);
  }
  return realOf(at);
};

const within = (child: string, parent: string): boolean => {
  const fold = (value: string) => (CASE_INSENSITIVE ? value.toLowerCase() : value);
  const relative = path.relative(fold(parent), fold(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/**
 * Whether a write to `target` lands where Workit says (#1048): not a path
 * built from a variable or a directory change it cannot resolve, nor the
 * directory an opaque writer runs in. git run in a directory is sure: it
 * writes that checkout's repository.
 */
const certain = (target: string): boolean => {
  const resolved = path.resolve(target);
  if (within(resolved, UNKNOWN_VAR) || within(resolved, UNKNOWN_DIR)) return false;
  const base = path.basename(resolved);
  return !base.startsWith(OPAQUE_TARGET) || base === `${OPAQUE_TARGET}git`;
};

/**
 * The real git dir and common dir git uses when run in real dir `dir` ([]
 * outside every repository); null when Workit cannot tell (a `.git` file
 * with no gitdir line).
 */
const gitDirsAt = (dir: string): string[] | null => {
  for (let at = dir; ; at = path.dirname(at)) {
    const dotGit = path.join(at, ".git");
    let gitDir: string | null = null;
    try {
      if (fs.statSync(dotGit).isDirectory()) gitDir = canonical(dotGit);
      else {
        const named = /^gitdir:\s*(.+?)\s*$/mu.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
        if (!named) return null;
        gitDir = canonical(path.resolve(at, named));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      // A bare repository, or a `.git` dir run in.
      if (["HEAD", "objects", "refs"].every((name) => fs.existsSync(path.join(at, name))))
        gitDir = canonical(at);
    }
    if (gitDir !== null) {
      const common = path.join(gitDir, "commondir");
      const shared = fs.existsSync(common)
        ? canonical(path.resolve(gitDir, fs.readFileSync(common, "utf8").trim()))
        : gitDir;
      return [gitDir, shared];
    }
    if (path.dirname(at) === at) return [];
  }
};

/**
 * The git checkout `file` is in (the nearest directory above it with a
 * `.git`), and whether `workit fanout worktree create` made it: its `.git`
 * file names an admin dir that holds the fanout token. Null outside any
 * repository.
 */
const checkoutOf = (file: string): { root: string; workit: boolean } | null => {
  for (let dir = canonical(file); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      const admin = fs.statSync(dotGit).isFile() ? gitDirsAt(dir)?.[0] : undefined;
      return { root: dir, workit: !!admin && fs.existsSync(path.join(admin, FANOUT_TOKEN_FILE)) };
    }
    if (path.dirname(dir) === dir) return null;
  }
};

/** The root of the Workit-made worktree `file` is in, else null. */
const workitWorktreeOf = (file: string): string | null => {
  try {
    const checkout = checkoutOf(file);
    return checkout?.workit ? checkout.root : null;
  } catch {
    return null;
  }
};

type Binding = {
  worktree: string;
  session: string;
  agentId: string;
  at: string;
};

// Bindings live in Workit's machine state dir, keyed by session and agent, so
// one is kept wherever the hook's cwd is (even outside every repository).
const bindingDir = (): string => path.join(resolveStateDir(), "worktree-bind");

const bindingFile = (session: string, agentId: string): string =>
  path.join(
    bindingDir(),
    `${createHash("sha256").update(`${session}\0${agentId}`).digest("hex").slice(0, 32)}.json`,
  );

const readBinding = (file: string): Binding | null => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Binding>;
    return typeof value.worktree === "string" ? (value as Binding) : null;
  } catch {
    return null;
  }
};

/** The worktree `input`'s agent is bound to, while that worktree is still a Workit one. */
const boundWorktree = (input: HookInput): string | null => {
  const agentId = input.session.agentId;
  if (!agentId) return null;
  const binding = readBinding(bindingFile(input.session.id, agentId));
  return binding && workitWorktreeOf(binding.worktree) === binding.worktree
    ? binding.worktree
    : null;
};

const bind = (input: HookInput, worktree: string): void => {
  const agentId = input.session.agentId!;
  const file = bindingFile(input.session.id, agentId);
  const binding: Binding = {
    worktree,
    session: input.session.id,
    agentId,
    at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(binding));
  try {
    if (inWorkitWorkspace(input.cwd))
      appendHookObserved(input.cwd, {
        type: "worktree.bound",
        actor: { host: input.host, session: input.session.id, agentId },
        agentType: input.session.agentType,
        worktree,
      });
  } catch {
    // The binding file is what the hook reads; the row is evidence only.
  }
};

/**
 * Claude Code's own isolation: the agent runs in a linked worktree (its `.git`
 * is a file) whose root is exactly `<repo>/.claude/worktrees/agent-<its id>`.
 * A directory that only looks like one is not.
 */
export const hostIsolated = (cwd: string, agentId: string | null): boolean => {
  try {
    if (agentId === null) return false;
    const checkout = checkoutOf(cwd);
    if (!checkout) return false;
    const dotGit = path.join(checkout.root, ".git");
    if (!fs.statSync(dotGit).isFile()) return false;
    const [adminDir, gitDir] = gitDirsAt(checkout.root) ?? [];
    // The admin dir must point back at this checkout: a `.git` file naming a
    // sibling's admin dir does not make a directory that sibling's.
    const back = fs.readFileSync(path.join(adminDir, "gitdir"), "utf8").trim();
    if (path.relative(canonical(path.resolve(adminDir, back)), canonical(dotGit)) !== "")
      return false;
    const expected = path.join(path.dirname(gitDir), ".claude", "worktrees", `agent-${agentId}`);
    return path.relative(canonical(expected), checkout.root) === "";
  } catch {
    return false;
  }
};

/** A target as the agent spelled it, in the platform's separators (Git Bash spells `C:/…`). */
const shown = (target: string): string => {
  const named = /^\.workit-(?:live-target$|runs-)/.test(path.basename(target))
    ? path.dirname(target)
    : target;
  return path.sep === "\\" ? named.replaceAll("/", "\\") : named;
};

/** A two-line deny: what was refused, then why. */
const deny = (what: string, unblock: string): HookDecision => ({
  kind: "deny",
  reason: `${what}.\n${unblock}`,
  unblock,
});

const unboundDeny = (input: HookInput, target: string): HookDecision =>
  deny(
    `workit worktree confinement: implementer ${input.session.agentId} is not working in a Workit worktree yet, and ${shown(target)} is outside every one`,
    "Why: work only in your brief's worktree (`workit fanout worktree create <slice>`); with none, tell the lead.",
  );

const outsideDeny = (input: HookInput, worktree: string, target: string): HookDecision =>
  deny(
    `workit worktree confinement: implementer ${input.session.agentId} is bound to the worktree ${worktree}, and ${shown(target)} is outside it`,
    `Why: edit only under ${worktree}, git one verb per call (\`workit git --cwd ${worktree} commit -m … -- <paths>\`); the rest is a follow-up.`,
  );

/**
 * Judge an implementer's edit or mutating command by the absolute paths it
 * changes (`targets`). Only certain targets inside a git checkout, or
 * Workit's binding records, are judged (scratch and temp files elsewhere are
 * host policy). Binds on the first target inside a Workit worktree; denies a
 * target outside the bound worktree (or, unbound, outside every Workit
 * worktree), naming it as the agent spelled it.
 */
export function confineImplementer(input: HookInput, targets: readonly string[]): HookDecision {
  try {
    if (!input.session.agentId || hostIsolated(input.cwd, input.session.agentId)) return NONE;
    const bindings = canonical(bindingDir());
    const judged = targets
      .filter(certain)
      .map((named) => ({ named, real: canonical(named) }))
      .filter(({ real }) => within(real, bindings) || checkoutOf(real) !== null);
    if (judged.length === 0) return NONE;
    let worktree = boundWorktree(input);
    if (!worktree) {
      for (const { real } of judged) {
        worktree = within(real, bindings) ? null : workitWorktreeOf(real);
        if (worktree) break;
      }
      if (!worktree) return unboundDeny(input, judged[0].named);
      bind(input, worktree);
    }
    const root = canonical(worktree);
    const outside = judged.find(({ real }) => !within(real, root) || within(real, bindings));
    return outside ? outsideDeny(input, worktree, outside.named) : NONE;
  } catch {
    return NONE;
  }
}

const MUTATING_REMOTE = new Set([
  "add",
  "remove",
  "rm",
  "rename",
  "set-url",
  "set-head",
  "set-branches",
  "prune",
]);

/**
 * Whether git `args` (the subcommand first) change what the lead owns: the
 * repository's worktrees, refs other than by commit, the shared stash, or
 * its configuration and remotes.
 */
const leadOwnedGit = (args: readonly string[]): boolean => {
  const [sub = "", ...rest] = args;
  if (rest.some((arg) => arg === "--help" || arg === "-h")) return false;
  const names = rest.filter((arg) => !arg.startsWith("-"));
  const flag = (pattern: RegExp) => rest.some((arg) => pattern.test(arg));
  switch (sub) {
    case "worktree":
      return names[0] !== undefined && names[0] !== "list";
    case "update-ref":
      return true;
    case "symbolic-ref":
      return names.length > 1 || flag(/^(?:-d|--delete)$/);
    case "branch":
      return flag(/^-[a-zA-Z]*[dDfmMcC]|^--(?:delete|force|move|copy)$/);
    case "tag":
      return flag(/^-[a-zA-Z]*[df]|^--(?:delete|force)$/);
    case "push": {
      if (flag(/^(?:-d|--delete|--mirror|--prune)$/)) return true;
      // names[0] is the remote; the rest are refspecs. `git push [-u] [remote]` and
      // `git push --force-with-lease [remote]` (the current branch) stay the implementer's.
      const refspecs = names.slice(1);
      return (
        refspecs.some((name) => name.includes(":") || name.startsWith("+")) ||
        (refspecs.length > 0 && flag(/^-[a-zA-Z]*f|^--force/))
      );
    }
    case "replace":
    case "filter-branch":
    case "gc":
    case "prune":
    case "repack":
    case "sparse-checkout":
      return true;
    case "notes":
    case "reflog":
    case "submodule":
      return !/^(?:list|show|status|exists)$/.test(names[0] ?? "list");
    case "stash":
      return names[0] === "drop" || names[0] === "clear";
    case "remote":
      return MUTATING_REMOTE.has(names[0] ?? "");
    case "config":
      return configWrites(rest);
    default:
      return false;
  }
};

/** A `workit [globals] fanout plan|worktree …` in `args` (also behind `check --`). */
const leadOwnedWorkit = (args: readonly string[]): boolean =>
  !args.includes("--help") &&
  args.some((_, start) => {
    if (start > 0 && !/(?:^|[\\/])workit(?:\.exe|\.cmd)?$/.test(args[start - 1])) return false;
    const [verb, sub] = skipWorkitGlobals(args.slice(start)).rest;
    return verb === "fanout" && /^(?:plan|worktree)$/.test(sub ?? "");
  });

const leadOwnedDeny = (input: HookInput, command: string): HookDecision =>
  deny(
    `workit worktree confinement: implementer ${input.session.agentId} may not run \`${command.slice(0, 160)}\``,
    "Why: worktrees, other branches, refs, remotes, git config, the stash and the fan-out plan belong to the lead: a follow-up.",
  );

/**
 * Judge an implementer's shell command: deny what the lead owns, then confine
 * every path it may change (the strict analysis, see `shellMutationTargets`).
 */
export function confineImplementerShell(
  input: HookInput,
  command: string,
  dialect: ShellDialect = "posix",
): HookDecision {
  try {
    if (!input.session.agentId || hostIsolated(input.cwd, input.session.agentId)) return NONE;
    if (
      rawInvocations(command, dialect).some(
        (invocation) => invocation.tool === "git" && leadOwnedGit(invocation.args),
      ) ||
      workitInvocations(command, dialect).some(leadOwnedWorkit)
    )
      return leadOwnedDeny(input, command);
  } catch {
    // An unanalysable command falls through to the path confinement.
  }
  return confineImplementer(input, shellMutationTargets(input.cwd, command, dialect, true));
}

// --- judges: verifiers and reviewers write only in a scratch dir (#790) ----

/** A judge's scratch dir, at a checkout root (fanout-worktree.ts SCRATCH_DIR). */
const SCRATCH = ".workit-scratch";

/** The git common dir of the checkout at `root`: what its linked worktrees share. */
const commonDir = (root: string): string => gitDirsAt(root)?.[1] ?? "";

/**
 * Whether the real path `real` is in the scratch dir at the root of a
 * checkout of repository `repo` (its common dir; null outside every
 * repository: any), a scratch git repository made inside it included.
 */
const inScratch = (real: string, repo: string | null): boolean => {
  for (let dir = real; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (path.basename(dir) !== SCRATCH) continue;
    const root = path.dirname(dir);
    const checkout = checkoutOf(root);
    // Any repository's Workit worktree: a candidate the lead made elsewhere.
    if (checkout?.root === root && (repo === null || checkout.workit || commonDir(root) === repo))
      return true;
  }
  return false;
};

/** Whether real path `real` is a `.git` file or inside a `.git` dir: git's own files, written only through git. */
const inGitDir = (real: string): boolean => real.split(/[\\/]/).includes(".git");

/**
 * An unquoted heredoc whose body holds `$(…)` or a backtick: the shell runs
 * that command while it writes the file, whatever the file is (#790).
 */
const substitutingHeredoc = (command: string): boolean => {
  for (const match of command.matchAll(/(?<!<)<<-?[ \t]*([^\s<>;&|()]+)/g)) {
    const delimiter = match[1];
    if (/['"\\]/.test(delimiter)) continue;
    const newline = command.indexOf("\n", match.index + match[0].length);
    if (newline < 0) continue;
    const lines = command.slice(newline + 1).split("\n");
    const end = lines.findIndex((line) => line.trim() === delimiter);
    // `$((…))` is arithmetic, not a command (a `$(` inside it still is).
    if (/\$\((?!\()|`/.test((end < 0 ? lines : lines.slice(0, end)).join("\n"))) return true;
  }
  return false;
};

/**
 * A judge writes in the scratch dir of any checkout of the judged repository:
 * the hook cwd's, and the candidate worktree's when `target` is in another
 * checkout of the same repository (#792 item 32), so the deny names both.
 * Line 2 is the call to retry with (`retry` given the scratch dir it writes
 * to), else why there is none.
 */
const judgeDeny = (
  input: HookInput,
  what: string,
  target?: string,
  retry?: (scratch: string) => string | null | undefined,
): HookDecision => {
  const role = input.session.agentType?.endsWith("reviewer") ? "reviewer" : "verifier";
  const root = checkoutOf(input.cwd)?.root;
  const candidate = target ? checkoutOf(target)?.root : undefined;
  const other =
    root && candidate && candidate !== root && commonDir(candidate) === commonDir(root)
      ? path.join(candidate, SCRATCH)
      : undefined;
  const scratch = root
    ? `${path.join(root, SCRATCH)}${other ? ` or ${other}` : ""}`
    : `${SCRATCH}/ at the root of the checkout you judge`;
  // A retry runs in a POSIX shell, Git Bash on Windows too: the scratch dir with forward slashes.
  const call = root ? retry?.((other ?? path.join(root, SCRATCH)).replaceAll("\\", "/")) : null;
  const unblock = call
    ? `Retry as: ${call}`
    : "Why: write only there (mkdir -p it); a fix the candidate needs is a finding (`workit finding record`).";
  return {
    kind: "deny",
    reason: `workit scratch confinement: ${role} ${input.session.agentId} may write only in its scratch dir ${scratch}, and ${what}.\n${unblock}`,
    unblock,
  };
};

/** `command` with its redirect or `tee` to `target` (run in `cwd`) moved into `dir`, else null. */
const movedInto = (command: string, cwd: string, target: string, dir: string): string | null => {
  for (const { words, redirects } of segmentsOf(command))
    for (const word of [...redirects, ...(path.basename(words[0] ?? "") === "tee" ? words : [])])
      if (path.resolve(cwd, word) === path.resolve(cwd, target)) {
        const moved = command.replace(
          new RegExp(
            `((?:>>?\\|?|\\btee(?:\\s+-a)?)\\s*)(['"]?)${word.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&")}\\2(?![^\\s;&|)])`,
          ),
          (_, lead: string) => `${lead}${dir}/${path.basename(word)}`,
        );
        return moved === command ? null : moved;
      }
  return null;
};

/**
 * Judge a verifier's or reviewer's edit or command by the absolute paths it
 * changes: each certain one must be in the scratch dir of a checkout of the
 * judged repository (the hook cwd's). git is judged by the repository it
 * runs against, so only a scratch repository's own git writes pass.
 */
export function confineJudge(
  input: HookInput,
  targets: readonly string[],
  placeholders: ReadonlySet<string> = placeholdersOf(targets),
  command?: string,
): HookDecision {
  try {
    if (!input.session.agentId) return NONE;
    const judged = checkoutOf(input.cwd);
    const repo = judged ? commonDir(judged.root) : null;
    // Scratch, or this session's own temp dir in Claude Code's layout
    // (`/tmp/claude-<uid>/<project>/<session id>/`), never all of /tmp.
    const scratch = (real: string) =>
      inScratch(real, repo) ||
      [os.tmpdir(), "/tmp"].some((dir) => {
        const [host, , session] = path.relative(canonical(dir), real).split(path.sep);
        return /^claude-\d+$/.test(host) && session === input.session.id;
      });
    for (const target of targets) {
      if (!certain(target)) continue;
      const real = canonical(target);
      // git writes the git dir it finds from where it runs, not that directory.
      const runsGit =
        placeholders.has(target) &&
        /^\.workit-(?:runs-git|live-target)$/.test(path.basename(target));
      const gitDirs = runsGit ? gitDirsAt(path.dirname(real)) : [];
      if (
        gitDirs === null ||
        (runsGit
          ? gitDirs.length > 0
            ? gitDirs.every(scratch)
            : scratch(real)
          : scratch(real) && !inGitDir(real))
      )
        continue;
      return judgeDeny(input, `${shown(target)} is outside it`, target, (dir) =>
        !command || runsGit ? null : movedInto(command, input.cwd, target, dir),
      );
    }
    return NONE;
  } catch {
    return NONE;
  }
}

/**
 * Judge a verifier's or reviewer's shell command: an unquoted heredoc that
 * runs a command substitution, then every path it may change (the strict
 * analysis, a push and git's ref, config and worktree writes).
 */
export function confineJudgeShell(
  input: HookInput,
  command: string,
  dialect: ShellDialect = "posix",
): HookDecision {
  try {
    if (!input.session.agentId) return NONE;
    // bash joins a backslash-newline first (`<<\` then `EOF` is an unquoted `<<EOF`).
    if (dialect === "posix" && substitutingHeredoc(command.replaceAll("\\\n", "")))
      return judgeDeny(
        input,
        "an unquoted heredoc runs the `$(…)` or backtick command in its body: quote the delimiter (<<'EOF')",
        undefined,
        () => command.replace(/<<(-?)[ \t]*(\w+)/g, "<<$1'$2'"),
      );
    let git: string[] = [];
    try {
      git = rawInvocations(command, dialect).flatMap(({ tool, dir, args }) =>
        tool === "git" && dir !== undefined && (args[0] === "push" || leadOwnedGit(args))
          ? [path.join(path.resolve(input.cwd, dir ?? "."), `${OPAQUE_TARGET}git`)]
          : [],
      );
    } catch {
      // The strict analysis below still judges the command.
    }
    const targets = shellMutationTargets(input.cwd, command, dialect, true);
    const confined = confineJudge(
      input,
      [...targets, ...git],
      new Set([...git, ...placeholdersOf(targets)]),
      command,
    );
    if (confined.kind !== "none") return confined;
    const unknown = unknownVariablePath(input.cwd, command, dialect);
    return unknown
      ? judgeDeny(
          input,
          `\`${unknown.raw}\` is built from \`${unknown.word}\`, which this command does not set: assign it first (\`S=${SCRATCH}/x; … $S\`) or name the path`,
        )
      : NONE;
  } catch {
    return NONE;
  }
}

/**
 * The first path a command writes or removes that a variable it never sets
 * leaves unknown (#1171: the chain's own assignments are followed), with
 * that variable. A path a `cd` left unknown is not one: `cd x || exit` is common.
 */
const unknownVariablePath = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
): { raw: string; word: string } | null => {
  const { writes, removes, unresolved } = effectsOf(command, { cwd, env: process.env, dialect });
  for (const { raw, abs, segment } of [...writes, ...removes]) {
    if (abs !== null) continue;
    const variable = unresolved.find(
      (item) =>
        item.segment === segment &&
        (item.kind === "var-unset" || item.kind === "var-opaque") &&
        raw.includes(item.word),
    );
    if (variable) return { raw, word: variable.word };
  }
  return null;
};
