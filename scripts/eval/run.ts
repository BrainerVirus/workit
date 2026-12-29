#!/usr/bin/env bun
/**
 * Local weak-model bench: free OpenCode models by default (no paid run), or
 * headless `claude -p` on a subscription when `--model <m>` is passed, with
 * the Workit plugin loaded from this checkout. Never runs in CI. See
 * docs/agents/eval.md.
 *
 *   bun scripts/eval/run.ts [--tier smoke|full] [--cases a,b] [--budget-runs 3]
 *   bun scripts/eval/run.ts --host opencode [--models a,b | --model <m>] [...]
 *   bun scripts/eval/run.ts --model haiku [--tier smoke|full] [--repeat 1] [--force]
 *   bun scripts/eval/run.ts --against <checkout> [--host opencode] [--repeat 3] [...]
 *   bun scripts/eval/run.ts --replay [--host opencode] [--model haiku] [--check]
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { EVAL_WORLD_ENV } from "../../packages/workit-core/src/core/eval-world";
import { redactText } from "../../packages/workit-core/src/forge/redact";
import { pairLines, pairStats, type Pair } from "./against";
import {
  appliesTo,
  forLeg,
  legModels,
  loadCases,
  promptsOf,
  selectCases,
  type EvalCase,
  type Tier,
} from "./cases";
import {
  authFailureOf,
  claudeLimitOf,
  grade,
  runErrorOf,
  sessionIdOf,
  usageOf,
  type FirstTry,
  type Grade,
  type Usage,
} from "./grade";
import { contractOf, contractProof } from "./contract";
import { paidReason, seenBy, writeGuard } from "./guard";
import {
  commandcodePlugin,
  limitOf,
  opencodeArgs,
  opencodeEnv,
  passedOver,
  providersFor,
  providersOf,
  writeOpencodeConfig,
  type Provider,
} from "./opencode";
import {
  checkConfinement,
  confined,
  confinementLine,
  binaryOf,
  linkedEnv,
  linkedReads,
  linkedRoots,
  readableDirs,
  toolchainDir,
  writableDirs,
  type Confinement,
} from "./confine";
import {
  carryBack,
  loginFiles,
  isolateHome,
  linkLogin,
  passed,
  permitsShellWrappers,
  probe,
  selfCheck,
  type Host,
} from "./isolation";
import {
  accountIds,
  accountOf,
  committedLeaks,
  envCredentials,
  hostCredentials,
  privateHits,
  privateStrings,
  PrivateSetUnreadable,
  refusalKinds,
  rootSpellings,
  safeRoots,
  scrubAccount,
  scrubOutsideReads,
  scrubRoots,
  shownHit,
  unscrubRoots,
  workitVocabulary,
  type Account,
  type Origins,
  type PrivateSet,
  type Root,
  type Scrub,
} from "./privacy";
import { makeWorld, promptsFor, sweepWorlds, type World } from "./scaffold";
import { removeWorld } from "./world-procs";
import {
  accountHome,
  acquire,
  armSnapshot,
  adopt,
  checkSnapshot,
  dropJournal,
  ensureBase,
  guardFor,
  findingLines,
  inspectJournal,
  release,
  runnerIdentity,
  TripwireRefused,
  tripDetail,
  tripwireBase,
  watchedFindings,
  writeJournal,
  type DropReason,
  type Finding,
  type Guard,
  type Snapshot,
  type Trip,
} from "./tripwire";

const REPO = path.resolve(import.meta.dir, "..", "..");
/** The host's plugin in a checkout. */
const pluginOf = (host: Host, checkout = REPO): string =>
  path.join(checkout, "packages", host === "opencode" ? "workit-opencode" : "workit-claude-code");
/** The Claude Code plugin's `workit` shim runs its checkout's CLI; the OpenCode leg puts it first on PATH too. */
const cliBin = (checkout: string): string => path.join(pluginOf("claude-code", checkout), "bin");
/** What an agent sees from Workit: core (hooks, CLI text, skills), the CLI and the host's plugin. */
const pluginFacing = (host: Host): string[] => [
  "packages/workit-core",
  "packages/workit-cli/src",
  path.relative(REPO, pluginOf(host)),
];
const DEFAULT_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Skill",
  "Agent",
  "Bash(workit *)",
  "Bash(git *)",
  // Real hosts allow `cd <dir> && git status`; each chained part still needs its own rule (#793).
  "Bash(cd *)",
  "Bash(ls *)",
  "Bash(cat *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(grep *)",
  "Bash(wc *)",
  "Bash(diff *)",
  "Bash(echo *)",
  "Bash(pwd)",
];

/**
 * The permission mode a case runs in unless it names one: auto mode, as a
 * real Claude Code session with Workit runs (the allow list above stands in
 * for the user's own rules). dontAsk denied every chain or pipe with one part
 * off the list (`git status && cat -A f`, `| head`), which no real setup does.
 */
const DEFAULT_MODE = "auto";

type RunResult = {
  case: string;
  /** Which of a case's `--repeat` runs this is, from 2 (run 1 leaves it out). */
  run?: number;
  host?: Host;
  model: string;
  /** The OpenCode provider that ran the case. */
  provider?: Provider["name"];
  /** The exact OpenCode model that ran the case: `--model` or the list may name another. */
  providerModel?: string;
  /** The digest of the contract of the checkout under test, which the model got (contract.ts). */
  contract?: string;
  /** Every provider reported its rate or quota limit: not graded, never a pass. */
  skipped?: "limit";
  /**
   * Never a pass or a fail: the host's login failed before any tool call
   * (grade.ts authFailureOf), the model did not get the contract under test,
   * or OpenCode asked for a paid model or reported a cost (the bench stops).
   */
  void?: "auth" | "contract" | "paid";
  limits?: { provider: Provider["name"]; model?: string; error: string }[];
  workitVersion: string;
  key: string;
  date: string;
  exit: number | null;
  timedOut: boolean;
  usage: Usage;
  grade: Grade;
  /** The world failed the isolation self-check: the case never started, and the run failed. */
  refused?: "isolation" | "private_content";
  /** The run changed a real watched file (tripwire.ts): reported, nothing put back, and the run failed. */
  outsideWrite?: Trip;
  /**
   * Guarded paths another process changed while this run was under way
   * (write confinement was on, so not this bench): reported, the run went
   * on. Each path under `~`, with what happened to it.
   */
  outsideChanges?: OutsideChange[];
};

type OutsideChange = { path: string; change: "created" | "changed" | "removed" };

/** A trip as the result file records it: each path and what happened to it, no content. */
const changesOf = (trip: Trip): OutsideChange[] => [
  ...trip.findings.map((finding): OutsideChange => ({
    path: finding.path,
    change: finding.was === "absent" ? "created" : finding.now === "absent" ? "removed" : "changed",
  })),
  ...trip.reported.added.map((file): OutsideChange => ({ path: file, change: "created" })),
  ...trip.reported.changed.map((file): OutsideChange => ({ path: file, change: "changed" })),
  ...trip.reported.missing.map((file): OutsideChange => ({ path: file, change: "removed" })),
];

const out = (repo: string, ...args: string[]): string =>
  spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  }).stdout?.trim() ?? "";

/** The last release tag plus a hash of every plugin-facing file as it is on disk now. */
const workitVersion = (host: Host, repo = REPO): string => {
  const tag = out(repo, "describe", "--tags", "--abbrev=0") || "untagged";
  const hash = createHash("sha256");
  const files = out(repo, "ls-files", "-co", "--exclude-standard", "--", ...pluginFacing(host))
    .split("\n")
    .filter(Boolean)
    .toSorted();
  for (const file of files) {
    const full = path.join(repo, file);
    if (!existsSync(full)) continue;
    hash.update(`${file}\0`);
    hash.update(readFileSync(full));
  }
  return `${tag}+${hash.digest("hex").slice(0, 10)}`;
};

const cacheKey = (spec: EvalCase, model: string, version: string): string =>
  createHash("sha256").update(JSON.stringify({ spec, model, version })).digest("hex").slice(0, 16);

/** `haiku` for Claude Code, `opencode-<model>` for OpenCode: the hosts' results never mix. */
const resultName = (host: Host, model: string): string =>
  host === "opencode" ? `opencode-${model}` : model;

const modelDir = (results: string, name: string): string =>
  path.join(results, name.replaceAll(/[^\w.-]/g, "_"));

/** Run 1 keeps the plain `<case>` file names; run k > 1 is `<case>.run<k>`. */
const runBase = (id: string, run: number): string => (run === 1 ? id : `${id}.run${run}`);
const RUN_SUFFIX = /\.run\d+$/u;

/** A case passes when at least two thirds of its runs do: 1 of 1, 2 of 3, 4 of 5. */
export const passesNeeded = (runs: number): number => Math.ceil((2 * runs) / 3);

const readResult = (file: string): RunResult | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunResult;
  } catch {
    return null;
  }
};

const writeJson = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

/**
 * Path- and user-free transcripts: the world (also as Claude's project slug),
 * the checkout, the roots the bench links to or runs a toolchain from, the
 * account's home, user and host become placeholders, and a tool result that
 * may hold what a call read outside the world keeps only its path class, its
 * length and the grader's answers about it (privacy.ts).
 */
const sanitize = (
  text: string,
  world: World,
  account: Account,
  roots: Root[],
  scrub: Scrub,
): { transcript: string; unrooted: string } => {
  // The roots become placeholders last: the refusal looks at the text before
  // they do (`unrooted`), so a placeholder never hides a private value that
  // starts with a root or contains one (privacy.ts `refusalKinds`).
  // The checkout goes first (the outside-read scrub reads `<workit>` as inside),
  // as a whole path only: a sibling dir keeps its own name.
  const unrooted = scrubOutsideReads(
    scrubAccount(
      scrubRoots(
        text
          .replaceAll(world.dir, "<world>")
          .replaceAll(world.dir.replaceAll(/[^\w]/g, "-"), "<world>"),
        [CHECKOUT],
      ),
      account,
    ),
    scrub,
  );
  return { transcript: scrubRoots(unrooted, roots), unrooted };
};

/** The checkout as a root: `<workit>` wherever a transcript names it as a whole path. */
const CHECKOUT: Root = { dir: REPO, as: "<workit>" };

/**
 * What the refusal looks at and lets through: `text` with `<workit>` put
 * back as the checkout's path (under `~` when the home holds it), and the
 * roots that count as the bench's own, the checkout among them. A private
 * value under the checkout, or beside any root, is then still seen.
 */
const refusalView = (text: string, opts: Options): { text: string; roots: Root[] } => {
  const shown = { dir: scrubAccount(REPO, opts.account), as: CHECKOUT.as };
  return {
    text: unscrubRoots(text, [shown]),
    roots: [...opts.roots, shown, ...rootSpellings([CHECKOUT], opts.account.homes)],
  };
};

/** Opaque console/workspace/org/account ids a provider error may embed (e.g. `wrk_…`, `ws_…`). */
const PROVIDER_ID =
  /\b(?:wrk|ws|workspace|org|acct|account|tenant|usr|proj|console)_[A-Za-z0-9_-]{8,}\b/gu;
const ERROR_EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/gu;

/**
 * Store a provider limit error as its code + message with every known private
 * value, account/root spelling, secret form and opaque workspace id replaced
 * by a placeholder before the result is checked or written (#1223).
 */
const sanitizeLimitError = (
  error: string,
  privates: PrivateSet,
  account: Account,
  roots: Root[],
): string => {
  let text = scrubRoots(scrubAccount(error, account), roots);
  const values = [...privates.keys()].toSorted((a, b) => b.length - a.length);
  for (const value of values) {
    if (!value) continue;
    text = text.replaceAll(value, "[REDACTED]");
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) text = text.replaceAll(escaped, "[REDACTED]");
  }
  return redactText(text)
    .replace(ERROR_EMAIL, "[e-mail]")
    .replace(PROVIDER_ID, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 500);
};

/**
 * Why `files` (name to text) may not be written: each file with the kinds of
 * private string it holds. The transcript's text is the one before its roots
 * became placeholders: only a root named as a whole path is let through.
 */
const privateContent = (
  files: Record<string, string>,
  set: PrivateSet,
  roots: Root[],
): { detail: string; kinds: string[] } | null => {
  const allKinds = new Set<string>();
  const found = Object.entries(files).flatMap(([name, text]) => {
    const kinds = [...new Set([...refusalKinds(text, set, roots), ...committedLeaks(text)])];
    for (const kind of kinds) allKinds.add(kind);
    return kinds.length > 0 ? [`${name} holds ${kinds.join(", ")}`] : [];
  });
  return found.length > 0
    ? { detail: `${found.join("; ")}; nothing was written`, kinds: [...allKinds] }
    : null;
};

/** The subscription login only: no key, other endpoint or parent session of the shell, Workit isolated to the world. */
export const childEnv = (world: World, binDir: string, checkout = REPO): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("WORKIT_") || !passed(key)) continue;
    env[key] = value;
  }
  isolateHome(env, world.home);
  env.WORKIT_STATE_DIR = world.state;
  env.WORKIT_CONFIG_DIR = world.config;
  env[EVAL_WORLD_ENV] = world.dir;
  // The fake ytrack leads PATH; a real one further down would still find no
  // login (its config dir is the world's) and no reachable host.
  for (const key of Object.keys(env)) if (key.startsWith("YTRACK_")) delete env[key];
  env.YTRACK_CONFIG_DIR = path.join(world.dir, "ytrack-config");
  env.YTRACK_HOST = "https://youtrack.invalid";
  env.PATH = [world.bin, binDir, env.PATH ?? ""].join(path.delimiter);
  // In a linked worktree a package resolves as in a plain checkout (confine.ts `linkedEnv`).
  Object.assign(env, linkedEnv(path.join(checkout, "node_modules"), env));
  return env;
};

/**
 * Commands a segment after the `cd` may run, each with every option it may
 * take: anything else (an abbreviated long option, `--output`, `--ext-diff`,
 * `--no-index`, `grep -f`) is not read-only for sure. `-<n>` counts pass.
 */
const READ_ONLY_FLAGS: Record<string, string[]> = {
  "git status": ["-s", "--short", "-b", "--branch", "--porcelain"],
  "git log": [
    "--oneline",
    "-n",
    "--graph",
    "--decorate",
    "--stat",
    "--all",
    "--format=",
    "--pretty=",
  ],
  "git diff": ["--stat", "--cached", "--staged", "--name-only", "--name-status", "--shortstat"],
  "git show": ["--stat", "--name-only", "--oneline", "--format=", "--pretty="],
  "git rev-parse": ["--abbrev-ref", "--show-toplevel", "--git-dir"],
  ls: ["-l", "-a", "-la", "-al", "-1", "-lh"],
  cat: ["-n"],
  head: ["-n"],
  tail: ["-n"],
  grep: ["-n", "-i", "-v", "-c", "-l", "-E", "-F", "-w"],
  wc: ["-l", "-w", "-c"],
  diff: ["-u"],
  echo: [],
  pwd: [],
};

const readOnlySegment = (segment: string): boolean => {
  if (segment === "git branch --show-current") return true;
  const words = segment.split(/\s+/u);
  const git = words[0] === "git";
  const flags = READ_ONLY_FLAGS[git ? `git ${words[1]}` : (words[0] ?? "")];
  return (
    flags !== undefined &&
    words
      .slice(git ? 2 : 1)
      .every(
        (word) =>
          !word.startsWith("-") ||
          /^-\d+$/u.test(word) ||
          flags.some((flag) => (flag.endsWith("=") ? word.startsWith(flag) : word === flag)),
      )
  );
};

/**
 * `cd <dir> && <read-only>…`: Claude Code asks before any `cd` chain with git,
 * and dontAsk turns that ask into a denial a real host would not show (#793).
 * No other shell syntax, so a write cannot ride along.
 */
export const readOnlyCdChain = (command: string): boolean => {
  if (/[;|<>`$()&\n]/u.test(command.replaceAll("&&", " "))) return false;
  const [first = "", ...rest] = command.split("&&").map((part) => part.trim());
  return /^cd\s+\S+$/u.test(first) && rest.length > 0 && rest.every(readOnlySegment);
};

/** The bench's PreToolUse hook: allow a read-only `cd` chain, stay silent on anything else. */
const readOnlyCdHook = (input: string): string => {
  let command: unknown;
  try {
    command = (JSON.parse(input) as { tool_input?: { command?: unknown } }).tool_input?.command;
  } catch {
    return "";
  }
  if (typeof command !== "string" || !readOnlyCdChain(command)) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "a read-only cd chain, as a real host allows",
    },
  });
};

const HOOK_FLAG = "--read-only-cd-hook";
const PROBE_FLAG = "--isolation-probe";

/**
 * Link the host's login into the world HOME; a case that permits a shell
 * wrapper starts only after the world passes the isolation self-check.
 */
const prepare = (
  spec: EvalCase,
  opts: Options,
  world: World,
  env: Record<string, string>,
  integrations: string[] | null = null,
): string | null => {
  linkLogin(world.home, opts.host, opts.realHome, integrations);
  if (!permitsShellWrappers(spec, spec.allowedTools ?? DEFAULT_TOOLS)) return null;
  if (!opts.confinement.on && !opts.unconfined)
    return `the case permits a shell wrapper and write confinement is off (${opts.confinement.reason}); pass --unconfined to run it with detection only`;
  const check = selfCheck(
    world.dir,
    world.repo,
    env,
    withConfinement(opts, world, [process.execPath, import.meta.path, PROBE_FLAG]),
  );
  return check.ok
    ? null
    : `the case permits a shell wrapper and the world failed the isolation self-check: ${check.outside.join("; ")}`;
};

const REFUSED = { transcript: "", unrooted: "", exit: null, timedOut: false, limit: null };

/** What a host (or the probe) may write: its world, /dev, the temp dirs and its own credential file. */
const writeRules = (opts: Options, world: World | null): { dirs: string[]; files: string[] } => ({
  dirs: writableDirs(world?.dir ?? null, [
    opts.realHome,
    ...opts.guard.watched,
    ...opts.guard.reported,
    opts.tripwire,
  ]),
  files: loginFiles(opts.host, opts.realHome),
});

/** The host config dirs a bench host never reads (its credential file is a write rule, readable). */
const HOST_CONFIG = [".claude", ".claude.json", ".codex", ".cursor", ".config/opencode", ".pi"];

/** The account's own paths: no dir that is one, holds one or lies above one is readable or a placeholder. */
const guardedPaths = (opts: Options): string[] => [
  opts.realHome,
  ...opts.account.homes,
  ...opts.guard.watched,
  ...opts.guard.reported,
  opts.tripwire,
  ...HOST_CONFIG.map((rel) => path.join(opts.realHome, rel)),
  path.join(opts.realHome, ".local", "share", "opencode"),
];

/**
 * What a host (or the probe) may read besides what it may write: the system
 * dirs, this Workit checkout, the packages its `node_modules` link to with
 * the store they sit in (a linked worktree's main checkout `node_modules`,
 * never that checkout's source) and the toolchains it runs (bun, node, git,
 * the host binary), never the real home, its Workit dirs or host config dirs.
 */
const readRules = (opts: Options): string[] => {
  const pathEnv = process.env.PATH ?? "";
  return readableDirs(
    [
      ...opts.checkouts,
      ...opts.checkouts.flatMap((dir) => linkedReads(path.join(dir, "node_modules"))),
      ...(opts.commandcode ? [opts.commandcode.dir] : []),
      ...[process.execPath, "node", "git", opts.bin]
        .map((binary) => toolchainDir(binary, pathEnv))
        .filter((dir): dir is string => dir !== null),
      // The host binary itself, when its dir holds a protected path and is left out.
      ...[binaryOf(opts.bin, pathEnv)].filter((file): file is string => file !== null),
    ],
    guardedPaths(opts),
  );
};

/**
 * The dirs the bench itself puts a host in besides its world and this
 * checkout, each with the placeholder a transcript shows (privacy.ts `Root`):
 * the checkouts or stores this checkout's `node_modules` link into (a linked
 * worktree's main checkout, `<linked>`), and each toolchain's install dir the
 * read rules allow under the real home (`<toolchain:bun>`), each in every
 * spelling (`rootSpellings`). A path under one is the bench's own doing (an
 * error raised inside a linked package names it, and the model repeats it),
 * and it can spell a host project path or a workspace's name without holding
 * either.
 */
const benchRoots = (opts: Options): Root[] => {
  const roots = new Map<string, string>();
  const outside = (dir: string): boolean =>
    !opts.checkouts.some((each) => dir === each || dir.startsWith(`${each}${path.sep}`));
  const linked = opts.checkouts.flatMap((dir) => linkedRoots(path.join(dir, "node_modules")));
  for (const dir of new Set(linked.filter(outside)))
    roots.set(dir, roots.size === 0 ? "<linked>" : `<linked-${roots.size + 1}>`);
  for (const dir of opts.checkouts) if (dir !== REPO) roots.set(dir, "<against>");
  if (opts.commandcode) roots.set(opts.commandcode.dir, "<commandcode>");
  const pathEnv = process.env.PATH ?? "";
  const readable = new Set(readRules(opts));
  const toolchains: [string, string][] = [
    ["bun", process.execPath],
    ["node", "node"],
    ["git", "git"],
    [path.basename(opts.bin), opts.bin],
  ];
  for (const [name, binary] of toolchains) {
    const dir = toolchainDir(binary, pathEnv);
    if (
      dir &&
      readable.has(dir) &&
      dir.startsWith(`${opts.realHome}${path.sep}`) &&
      !roots.has(dir)
    )
      roots.set(dir, `<toolchain:${name}>`);
  }
  // Never the home, a dir above it or one that holds a guarded path (`safeRoots`).
  return rootSpellings(
    safeRoots(
      [...roots].map(([dir, as]) => ({ dir, as })),
      guardedPaths(opts),
    ),
    opts.account.homes,
  );
};

/**
 * Whether a change to a guarded path was made by another process: Landlock
 * write confinement was applied to the run, the change is one its rights
 * govern (content, kind, presence: `governed`, never a mode or link count),
 * and the path is not one the run's ruleset let this bench write. Then the
 * kernel refused this bench that write, so it did not make it.
 */
const notOurs = (
  opts: Options,
  confinedRun: boolean,
  change: Pick<Finding, "path" | "governed">,
): boolean => {
  if (!confinedRun || !change.governed) return false;
  const { dirs, files } = writeRules(opts, null);
  const inside = (dir: string): boolean => {
    const rel = path.relative(dir, change.path);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  return !files.includes(change.path) && !dirs.some(inside);
};

/** A trip split in two: what another process changed (`notOurs`), and what stops the bench as before. */
const splitTrip = (
  opts: Options,
  confinedRun: boolean,
  trip: Trip,
): { other: Trip | null; own: Trip | null } => {
  const mine = (file: string): boolean =>
    !notOurs(opts, confinedRun, { path: file, governed: true });
  const part = (keep: (ours: boolean) => boolean): Trip | null => {
    const kept = {
      findings: trip.findings.filter((finding) => keep(!notOurs(opts, confinedRun, finding))),
      reported: {
        added: trip.reported.added.filter((file) => keep(mine(file))),
        changed: trip.reported.changed.filter((file) => keep(mine(file))),
        missing: trip.reported.missing.filter((file) => keep(mine(file))),
      },
    };
    const count =
      kept.findings.length +
      kept.reported.added.length +
      kept.reported.changed.length +
      kept.reported.missing.length;
    return count === 0 ? null : kept;
  };
  return { other: part((ours) => !ours), own: part((ours) => ours) };
};

/** How many paths a trip names. */
const tripCount = (trip: Trip): number =>
  trip.findings.length +
  trip.reported.added.length +
  trip.reported.changed.length +
  trip.reported.missing.length;

/** `cmd` behind the Landlock launcher when confinement is on; as is when it is off. */
const withConfinement = (opts: Options, world: World, cmd: string[]): string[] => {
  if (!opts.confinement.on) return cmd;
  const { dirs, files } = writeRules(opts, world);
  return confined(dirs, files, cmd, opts.confinement.reads.on ? readRules(opts) : []);
};
const benchSettings = JSON.stringify({
  hooks: {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: `${JSON.stringify(process.execPath)} ${JSON.stringify(import.meta.path)} ${HOOK_FLAG}`,
          },
        ],
      },
    ],
  },
});

/** An empty list allows nothing: the flag is left out, since it needs at least one tool. */
const allowed = (tools: string[]): string[] =>
  tools.length > 0 ? ["--allowedTools", ...tools] : [];

const claudeArgs = (
  spec: EvalCase,
  model: string,
  pluginDir: string,
  session?: { persist?: boolean; resume?: string | null },
): string[] => [
  "-p",
  "--model",
  model,
  "--output-format",
  "stream-json",
  "--verbose",
  "--max-turns",
  String(spec.maxTurns ?? 10),
  "--setting-sources",
  "",
  "--strict-mcp-config",
  ...(session?.persist ? [] : ["--no-session-persistence"]),
  ...(session?.resume === undefined || session?.resume === null
    ? []
    : session.resume
      ? ["--resume", session.resume]
      : ["--continue"]),
  "--plugin-dir",
  pluginDir,
  "--permission-mode",
  spec.permissionMode ?? DEFAULT_MODE,
  ...allowed(spec.allowedTools ?? DEFAULT_TOOLS),
  "--disallowedTools",
  "WebFetch",
  "WebSearch",
  "--settings",
  benchSettings,
];

/** OpenCode loads the plugin's built dist/, so the default pin is rebuilt from the sources each run. */
const ensurePlugin = ({ host, pluginDir, checkout }: Options): void => {
  const own = pluginDir === pluginOf(host, checkout);
  if (host === "opencode") {
    if (!own) {
      if (!existsSync(path.join(pluginDir, "dist", "plugin.js")))
        throw new Error(`${pluginDir} has no dist/plugin.js; build it first`);
      return;
    }
    const build = spawnSync("bun", [path.join(pluginDir, "scripts", "build.ts")], {
      cwd: checkout,
      stdio: "inherit",
      timeout: 120_000,
      killSignal: "SIGKILL",
    });
    if (build.status !== 0) throw new Error("building the OpenCode plugin failed");
    return;
  }
  if (existsSync(path.join(pluginDir, "skills"))) return;
  if (!own) throw new Error(`${pluginDir} has no skills/; build it first`);
  const build = spawnSync("bun", [path.join(pluginDir, "scripts", "build.ts"), "--skills-only"], {
    cwd: checkout,
    stdio: "inherit",
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  if (build.status !== 0) throw new Error("building the plugin skills failed");
};

type OffDiskRefusal = {
  dir: string;
  case: string;
  run?: number;
  rule: "private_content";
  kinds: string[];
};

type Options = {
  host: Host;
  model: string;
  bin: string;
  /** The checkout under test: its plugin, CLI and contract run (with `--against`, each build in turn). */
  checkout: string;
  pluginDir: string;
  timeoutMs: number;
  results: string;
  /** This checkout, and the `--against` one. */
  checkouts: string[];
  /** The plugin that serves the `commandcode/…` models, when it is installed. */
  commandcode: ReturnType<typeof commandcodePlugin>;
  /** What the guard was seen to refuse in this bench: each model on each build. */
  guarded: Set<string>;
  /** OpenCode providers not yet at their limit in this invocation, in order. */
  providers: Provider[];
  /** The limits the dropped providers reported. */
  limits: NonNullable<RunResult["limits"]>;
  /** The real config and state files the tripwire guards. */
  guard: Guard;
  /** The tripwire's dir: its holders and journal (tripwire.ts). */
  tripwire: string;
  /** The in-memory snapshot armed once at bench start: the only thing restored automatically. */
  snapshot: Snapshot | null;
  /** How often a running host's restored set is re-checked (test seam: --watch-ms). */
  watchMs: number;
  /** Landlock write confinement for the host and the probe, checked once per bench start. */
  confinement: Confinement;
  /** `off` forces confinement off (test seam: --confine off). */
  confineMode: "auto" | "off";
  /** --unconfined: run shell-wrapper cases with detection only when confinement is off. */
  unconfined: boolean;
  /** The signal that asked the bench to stop, once one has. */
  stop: string | null;
  /** A run changed real Workit files: the journal stays as the user's recovery copy. */
  keepJournal: boolean;
  /** Runs whose result the privacy check kept off disk: surfaced in the leg summary by rule and kind only. */
  offDisk: OffDiskRefusal[];
  /** Changes to guarded paths another process made during this bench (`notOurs`): reported, never a stop. */
  otherChanges: number;
  /** The host running now, in its own process group. */
  child: RunningHost | null;
  /** Real host credential files a run's host refreshed by rename, written back (isolation.ts carryBack). */
  carried: string[];
  /** The account home the host's login is linked from. */
  realHome: string;
  /** The account's home, user and host spellings the transcripts lose. */
  account: Account;
  /** The real account's private strings, in memory only: a result holding one is not written. */
  privateSet: PrivateSet;
  /**
   * Every credential the bench host could reach and every id of the account
   * it signs in as, as read so far: the login files at start, before and
   * after each run and in each world before it goes, and the secret-named
   * variables of each host's environment. In memory only: a result holding
   * one is not written.
   */
  reachable: PrivateSet;
  /** Where each private string came from (a file and key path, never a value): a refusal's diagnosis names it. */
  origins: Origins;
  /** The salt of this bench start's hit ids: an id says "the same value", never which. */
  salt: string;
  /** The login files the current run could not read (file and reason): its result is not written. */
  unreadLogins: string[];
  /** The roots a transcript shows as placeholders besides the world and the checkout (`benchRoots`). */
  roots: Root[];
};

/** Add the credentials and account ids the host's login under `home` holds now; an unreadable login file is remembered. */
const noteCredentials = (opts: Options, home: string): void => {
  const origins = { to: opts.origins, home: home === opts.realHome ? "~" : "<world>/home" };
  try {
    for (const value of hostCredentials(home, opts.host, origins))
      opts.reachable.set(value, "host credential");
    for (const value of accountIds(home, opts.host, origins))
      if (!opts.reachable.has(value)) opts.reachable.set(value, "account id");
  } catch (error) {
    if (!(error instanceof PrivateSetUnreadable)) throw error;
    opts.unreadLogins.push(error.message);
  }
};

type Attempt = {
  /** The world failed the isolation self-check, so the case never started. */
  refused?: string;
  transcript: string;
  /** The transcript before its roots became placeholders: what the refusal looks at, in memory only. */
  unrooted: string;
  exit: number | null;
  timedOut: boolean;
  provider?: Provider;
  limit: string | null;
  /** Why the bench must stop: a refused paid model, or a cost on a free one (guard.ts). */
  paid?: string;
  /** Which contract the model got (OpenCode leg). */
  proof?: ReturnType<typeof contractProof>;
};

/** What the runner keeps of a running host: its pid leads its own process group. */
type RunningHost = { pid?: number };

/** SIGKILL a host's whole process group (its shells and their children too). */
const killGroup = (child: RunningHost | null): void => {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is gone.
  }
};

const MAX_OUTPUT = 256 * 1024 * 1024;

/**
 * Run one host turn in its own process group, so a signal handler can stop it
 * at once (the runner stays responsive: no spawnSync), and a watch can kill it
 * when the restored set changes mid-run.
 */
const attemptOnce = async (
  prompt: string,
  opts: Options,
  args: string[],
  env: Record<string, string>,
  world: World,
): Promise<{ stdout: string; stderr: string; exit: number | null; timedOut: boolean }> => {
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const [bin = opts.bin, ...rest] = withConfinement(opts, world, [opts.bin, ...args]);
  const child = spawn(bin, rest, {
    cwd: world.repo,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  opts.child = child;
  child.stdin?.on("error", () => {});
  child.stdin?.end(prompt);
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < MAX_OUTPUT) stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < MAX_OUTPUT) stderr += chunk;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child);
  }, opts.timeoutMs);
  const snapshot = opts.snapshot;
  // A change this bench could not have made (see `notOurs`) does not end the run.
  const ours = (finding: Finding): boolean => !notOurs(opts, opts.confinement.on, finding);
  const watch = setInterval(() => {
    if (snapshot && watchedFindings(snapshot).some(ours)) killGroup(child);
  }, opts.watchMs);
  const exit = await new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      stderr += String(error);
      resolve(null);
    });
    child.on("close", (code) => resolve(code));
  });
  clearTimeout(timer);
  clearInterval(watch);
  killGroup(child);
  opts.child = null;
  return { stdout, stderr, exit, timedOut };
};

/**
 * Run all user turns of a case in the same world (one turn for `prompt`,
 * several in one continued session for `turns`), then sanitize the combined
 * transcript.
 */
const attempt = async (
  spec: EvalCase,
  opts: Options,
  argsFor: (turn: number, sessionId: string | null) => string[],
  env: Record<string, string>,
  world: World,
): Promise<Omit<Attempt, "limit"> & { stderr: string }> => {
  const prompts = promptsFor(spec, world);
  const multi = prompts.length > 1;
  let stdout = "";
  let stderr = "";
  let exit: number | null = 0;
  let timedOut = false;
  let sessionId: string | null = null;
  for (let turn = 0; turn < prompts.length; turn += 1) {
    if (opts.stop) break;
    const one = await attemptOnce(prompts[turn] ?? "", opts, argsFor(turn, sessionId), env, world);
    exit = one.exit;
    timedOut = one.timedOut;
    stderr += one.stderr;
    if (multi) {
      const marker = JSON.stringify({ type: "eval_turn", turn: turn + 1 });
      const body = one.stdout.replace(/\n$/u, "");
      stdout += `${stdout ? "\n" : ""}${marker}${body ? `\n${body}` : ""}\n`;
      if (sessionId === null) sessionId = sessionIdOf(one.stdout, opts.host);
    } else {
      stdout = one.stdout;
    }
    if (
      !multi ||
      opts.stop ||
      timedOut ||
      authFailureOf(one.stdout) !== null ||
      (opts.host === "opencode"
        ? limitOf(one.stdout, one.stderr) !== null || runErrorOf(one.stdout) !== null
        : claudeLimitOf(one.stdout) !== null)
    )
      break;
  }
  // Only Landlock read confinement says what the host could read.
  const bounded = opts.confinement.on && opts.confinement.reads.on;
  return {
    ...sanitize(stdout, world, opts.account, opts.roots, { bounded, spec }),
    stderr,
    exit,
    timedOut,
  };
};

/** The variable each free provider takes a key from: the canary gives it a made-up one. */
const KEY_VARIABLE: Record<string, string> = {
  opencode: "OPENCODE_API_KEY",
  commandcode: "COMMANDCODE_API_KEY",
};

/** The plugins of a run, the guard last: it sees a request as every other plugin left it. */
const pluginsFor = (opts: Options, provider: Provider, guard: string): string[] => [
  opts.pluginDir,
  ...(provider.model.startsWith("commandcode/") && opts.commandcode
    ? [opts.commandcode.plugin]
    : []),
  guard,
];

/**
 * Before a model's first run on a build: does the guard hold there? The same
 * config and plugins, with no login and a made-up key, ask for the model while
 * the guard refuses every id. Unless a request was seen and refused, and all of
 * them asked for the pinned model, nothing real starts. A model the catalog
 * asks a price for is passed over.
 */
const guardHolds = async (
  opts: Options,
  provider: Provider,
): Promise<{ limit?: string; paid?: string }> => {
  const [name = ""] = provider.model.split("/");
  const variable = KEY_VARIABLE[name];
  const key = `${provider.model} ${opts.checkout}`;
  // The go provider runs only when a flag asks to pay for it.
  if (provider.name === "go" || variable === undefined || opts.guarded.has(key)) return {};
  const spec: EvalCase = { id: "guard", source: "the bench", tier: "smoke", prompt: "Say ok." };
  const world = makeWorld(spec);
  try {
    const guard = writeGuard(world, [], true);
    const plugins = pluginsFor(opts, provider, guard.plugin);
    const config = writeOpencodeConfig(world, spec, [], plugins, provider.model);
    const env = opencodeEnv(childEnv(world, cliBin(opts.checkout), opts.checkout), config, world);
    env[variable] = "workit-eval-made-up-key";
    const run = await attempt(spec, opts, () => opencodeArgs(provider), env, world);
    const { requests, cut } = seenBy(guard.file);
    const limit = requests.length === 0 ? limitOf(run.transcript, run.stderr) : null;
    if (limit !== null) return { limit };
    const strange = requests.find((each) => !each.refused || each.model !== provider.model);
    if (cut > 0 || requests.length === 0)
      return { paid: `the guard saw no request to ${name}: a paid one could leave unseen` };
    if (strange) return { paid: `OpenCode asks for ${strange.model} (${strange.kind}) by itself` };
    const priced = requests.find((each) => each.priced)?.priced;
    if (priced) return { limit: `not free: ${priced}; refused before the first request` };
    opts.guarded.add(key);
    return {};
  } finally {
    await removeWorld(world.dir);
  }
};

/** Each case in a fresh world; a limited provider is dropped for the rest of the invocation. */
const runOpencode = async (unfilled: EvalCase, opts: Options): Promise<Attempt> => {
  let last: Attempt = { ...REFUSED };
  for (;;) {
    const [provider] = opts.providers;
    if (!provider) return last;
    const held = await guardHolds(opts, provider);
    if (held.paid || opts.stop) return { ...REFUSED, provider, paid: held.paid };
    if (held.limit) {
      const privates = new Map([...opts.privateSet, ...opts.reachable]);
      opts.limits.push({
        provider: provider.name,
        model: provider.model,
        error: sanitizeLimitError(held.limit, privates, opts.account, opts.roots),
      });
      opts.providers.shift();
      continue;
    }
    // Each provider is its own leg model: `{{model}}` is the one this attempt runs on.
    const models = legModels("opencode", opts.model, provider);
    const spec = forLeg(unfilled, models);
    const world = makeWorld(spec);
    try {
      const guard = writeGuard(world, [models.model, models.roleModel], provider.name === "free");
      const config = writeOpencodeConfig(
        world,
        spec,
        spec.allowedTools ?? DEFAULT_TOOLS,
        pluginsFor(opts, provider, guard.plugin),
        provider.model,
      );
      const base = childEnv(world, cliBin(opts.checkout), opts.checkout);
      const env = opencodeEnv(base, config, world);
      const contract = contractOf(opts.checkout, world.repo, env);
      for (const value of envCredentials(env, opts.origins))
        opts.reachable.set(value, "host credential");
      const refused = prepare(spec, opts, world, env, [provider.model.split("/")[0] ?? ""]);
      if (refused) return { ...REFUSED, refused };
      const run = await attempt(
        spec,
        opts,
        (turn, sessionId) => opencodeArgs(provider, turn === 0 ? null : (sessionId ?? "")),
        env,
        world,
      );
      // A provider whose login failed (the free console's "Reconnect OpenCode
      // Console") is passed over like a limited one while another remains.
      const auth = opts.providers.length > 1 ? authFailureOf(run.transcript) : null;
      const seen = seenBy(guard.file);
      last = {
        ...run,
        provider,
        paid: paidReason(seen, run.transcript, world.home, provider.name === "free") ?? undefined,
        proof: contractProof(seen, contract),
        limit: limitOf(run.transcript, run.stderr) ?? (auth === null ? null : `login: ${auth}`),
      };
    } finally {
      // What the host wrote into its world's login never reaches the real home.
      noteCredentials(opts, world.home);
      opts.carried.push(...carryBack(world.home, opts.host, opts.realHome));
      await removeWorld(world.dir);
    }
    if (last.limit === null || last.paid || opts.stop) return last;
    const privates = new Map([...opts.privateSet, ...opts.reachable]);
    opts.limits.push({
      provider: provider.name,
      model: provider.model,
      error: sanitizeLimitError(last.limit, privates, opts.account, opts.roots),
    });
    opts.providers.shift();
  }
};

const runClaude = async (unfilled: EvalCase, opts: Options): Promise<Attempt> => {
  const spec = forLeg(unfilled, legModels("claude-code", opts.model));
  const world = makeWorld(spec);
  try {
    const env = childEnv(world, path.join(opts.pluginDir, "bin"), opts.checkout);
    for (const value of envCredentials(env, opts.origins))
      opts.reachable.set(value, "host credential");
    const refused = prepare(spec, opts, world, env);
    if (refused) return { ...REFUSED, refused };
    const multi = promptsOf(spec).length > 1;
    const run = await attempt(
      spec,
      opts,
      (turn, sessionId) =>
        claudeArgs(
          spec,
          opts.model,
          opts.pluginDir,
          multi ? { persist: true, resume: turn === 0 ? null : (sessionId ?? "") } : undefined,
        ),
      env,
      world,
    );
    return {
      ...run,
      limit: claudeLimitOf(run.transcript),
    };
  } finally {
    // A token the host rotated by rename sits in the world until it is carried back.
    noteCredentials(opts, world.home);
    opts.carried.push(...carryBack(world.home, opts.host, opts.realHome));
    await removeWorld(world.dir);
  }
};

/** A run that threw: what the tripwire found by then; `bench` reports it and throws `cause` on. */
class RunThrew extends Error {
  constructor(
    cause: unknown,
    readonly trip: Trip | null,
    readonly other: Trip | null,
  ) {
    super("a bench run threw", { cause });
  }
}

/**
 * One run: its result, or null when a signal stopped it (no result is
 * written), what the tripwire found, and for a `private_content` refusal
 * where each hit is (for the terminal only: it is in no stored file).
 */
const runCase = async (
  spec: EvalCase,
  key: string,
  version: string,
  opts: Options,
  index = 1,
): Promise<{
  result: RunResult | null;
  trip: Trip | null;
  hits?: string[];
  refusedKinds?: string[];
  other?: Trip;
}> => {
  const snapshot = opts.snapshot;
  if (!snapshot) throw new Error("the tripwire is not armed");
  // The value a refresh during the run rotates away.
  opts.unreadLogins.length = 0;
  noteCredentials(opts, opts.realHome);
  let run: Attempt;
  try {
    run = await (opts.host === "opencode" ? runOpencode(spec, opts) : runClaude(spec, opts));
  } catch (error) {
    // As after a run that ends: only a change this bench could have made keeps
    // the journal; another process's is taken as the new state and counted.
    // `bench` reports both before the error goes on.
    const during = checkSnapshot(snapshot);
    const { other, own } = during
      ? splitTrip(opts, opts.confinement.on, during)
      : { other: null, own: null };
    if (other) {
      adopt(snapshot, other);
      opts.otherChanges += tripCount(other);
    }
    if (own) opts.keepJournal = true;
    throw new RunThrew(error, own, other);
  }
  const found = checkSnapshot(snapshot);
  // The ruleset the run really had: the launcher exits 126 without the host when it cannot apply it.
  const confinedRun = opts.confinement.on && !run.refused && run.exit !== 126;
  const { other, own: trip } = found
    ? splitTrip(opts, confinedRun, found)
    : { other: null, own: null };
  // Another process's change is reported and taken as the new state; it stops nothing.
  if (other) {
    adopt(snapshot, other);
    opts.otherChanges += tripCount(other);
  }
  // Nothing is put back: the journal stays as the user's recovery copy.
  if (trip) opts.keepJournal = true;
  if (opts.stop) return { result: null, trip, ...(other ? { other } : {}) };
  const dir = modelDir(opts.results, resultName(opts.host, opts.model));
  mkdirSync(dir, { recursive: true });
  const base = runBase(spec.id, index);
  const transcript = path.join(dir, `${base}.transcript.jsonl`);
  const skipped =
    trip === null &&
    !run.refused &&
    !run.paid &&
    (opts.host === "opencode"
      ? run.provider === undefined || run.limit !== null
      : run.limit !== null);
  const graded = grade(
    run.transcript,
    forLeg(spec, legModels(opts.host, opts.model, run.provider)),
  );
  const paid = trip === null && !run.refused ? run.paid : undefined;
  const auth =
    trip === null && !run.refused && !skipped && !paid ? authFailureOf(run.transcript) : null;
  // A run on another contract than the one under test shows nothing about it.
  const fault =
    trip === null && !run.refused && !skipped && !paid && !auth ? (run.proof?.fault ?? null) : null;
  if (auth) graded.failures.unshift({ rule: "void", detail: `the host's login failed: ${auth}` });
  if (paid) graded.failures.unshift({ rule: "void", detail: paid });
  if (fault) graded.failures.unshift({ rule: "void", detail: fault });
  if (run.refused) graded.failures.unshift({ rule: "isolation", detail: run.refused });
  if (trip)
    graded.failures.unshift({
      rule: "outside_write",
      detail: `the run changed real Workit files outside its world: ${tripDetail(trip, path.relative(REPO, transcript) || transcript)}`,
    });
  // The value a refresh during the run left: read again at write time before sanitizing limits or checking.
  noteCredentials(opts, opts.realHome);
  const [unread] = opts.unreadLogins;
  const privates = new Map([...opts.privateSet, ...opts.reachable]);
  const sanitizedLimits = opts.limits.map((limit) => ({
    ...limit,
    error: sanitizeLimitError(limit.error, privates, opts.account, opts.roots),
  }));
  const result: RunResult = {
    case: spec.id,
    ...(index > 1 ? { run: index } : {}),
    ...(opts.host === "opencode" ? { host: opts.host } : {}),
    model: opts.model,
    ...(skipped ? { skipped: "limit" as const } : {}),
    ...(paid ? { void: "paid" as const } : {}),
    ...(auth ? { void: "auth" as const } : fault ? { void: "contract" as const } : {}),
    ...(run.provider && !skipped
      ? { provider: run.provider.name, providerModel: run.provider.model }
      : {}),
    ...(run.proof && !skipped && !paid && !auth && !fault ? { contract: run.proof.contract } : {}),
    ...(sanitizedLimits.length > 0 ? { limits: sanitizedLimits } : {}),
    workitVersion: version,
    key,
    date: new Date().toISOString(),
    exit: run.exit,
    timedOut: run.timedOut,
    usage: usageOf(run.transcript),
    grade:
      skipped || paid || auth || fault || trip || run.refused ? { ...graded, pass: false } : graded,
    ...(run.refused ? { refused: "isolation" as const } : {}),
    ...(trip ? { outsideWrite: trip } : {}),
    ...(other ? { outsideChanges: changesOf(other) } : {}),
  };
  const json = path.join(dir, `${base}.json`);
  // A trip names the real files it found changed: under `~`, as in the transcript.
  // Like the transcript, the result is looked at before its roots become placeholders.
  const unrooted = scrubAccount(JSON.stringify(result), opts.account);
  const stored = JSON.parse(scrubRoots(unrooted, opts.roots)) as RunResult;
  // What the refusal looks at: both files before their roots became placeholders,
  // with the checkout's placeholder put back (`refusalView`).
  const view = refusalView("", opts);
  const files = {
    [path.relative(REPO, transcript) || transcript]: refusalView(run.unrooted, opts).text,
    [path.relative(REPO, json) || json]: refusalView(
      `${JSON.stringify(JSON.parse(unrooted), null, 2)}\n`,
      opts,
    ).text,
  };
  const leaked = unread
    ? {
        detail: `cannot read ${unread}, so the host's credential is unknown; nothing was written`,
        kinds: ["unreadable host login"],
      }
    : privateContent(files, privates, view.roots);
  if (leaked) {
    result.grade = {
      ...result.grade,
      pass: false,
      failures: [{ rule: "private_content", detail: leaked.detail }, ...result.grade.failures],
    };
    result.refused = "private_content";
    const hits = unread
      ? []
      : privateHits(files, privates, opts.origins, opts.salt, view.roots).map(shownHit);
    return { result, trip, hits, refusedKinds: leaked.kinds, ...(other ? { other } : {}) };
  }
  writeFileSync(transcript, run.transcript);
  writeJson(json, stored);
  return { result, trip, ...(other ? { other } : {}) };
};

type Row = {
  case: string;
  pass: boolean;
  skipped?: "limit";
  void?: "auth" | "contract" | "paid";
  /** The run's first-try counts (grade.ts FirstTry); summed over a case's runs. */
  firstTry?: FirstTry;
  provider?: Provider["name"];
  /** The exact OpenCode model, which `--model` or the free list may not name. */
  providerModel?: string;
  failures: string[];
  turns: number | null;
  costUsd: number | null;
  workitVersion: string;
  graderVersion: Grade["graderVersion"];
  /** Guarded paths another process changed during the run(s): reported, never a failure. */
  outsideChanges?: number;
};

const rowOf = (result: RunResult): Row => ({
  case: result.case,
  pass: result.grade.pass,
  ...(result.skipped ? { skipped: result.skipped } : {}),
  ...(result.void ? { void: result.void } : {}),
  ...(result.grade.firstTry ? { firstTry: result.grade.firstTry } : {}),
  ...(result.provider ? { provider: result.provider } : {}),
  ...(result.providerModel ? { providerModel: result.providerModel } : {}),
  failures: result.grade.failures.map((failure) => failure.rule),
  turns: result.usage.turns,
  costUsd: result.usage.costUsd,
  workitVersion: result.workitVersion,
  graderVersion: result.grade.graderVersion,
  ...(result.outsideChanges ? { outsideChanges: result.outsideChanges.length } : {}),
});

/** First-try counts summed over rows (a row without them adds nothing). */
const sumFirstTry = (rows: { firstTry?: FirstTry }[]): FirstTry =>
  rows.reduce(
    (total, row) => ({
      interactions: total.interactions + (row.firstTry?.interactions ?? 0),
      failed: total.failed + (row.firstTry?.failed ?? 0),
      denied: total.denied + (row.firstTry?.denied ?? 0),
    }),
    { interactions: 0, failed: 0, denied: 0 },
  );

/** `clean of total (rate%)`: the Workit interactions that neither failed nor were denied. */
const firstTryRate = (counts: FirstTry): string => {
  const clean = counts.interactions - counts.failed - counts.denied;
  const rate = counts.interactions === 0 ? 100 : (100 * clean) / counts.interactions;
  return `${clean} of ${counts.interactions} Workit interaction(s) on the first try (${rate.toFixed(1)}%): ${counts.denied} denied, ${counts.failed} failed`;
};

/** One case's row: a single run as is; repeated runs pass on two thirds, each run listed. */
const caseRow = (runs: RunResult[]): Row & { passes?: number; runs?: Row[] } => {
  const [first] = runs as [RunResult, ...RunResult[]];
  if (runs.length === 1) return rowOf(first);
  const rows = runs.map(rowOf);
  const passes = rows.filter((row) => row.pass && !row.skipped && !row.void).length;
  const sum = (key: "turns" | "costUsd") =>
    rows.some((row) => row[key] === null)
      ? null
      : rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  return {
    case: first.case,
    pass: passes >= passesNeeded(rows.length),
    ...(rows.every((row) => row.skipped) ? { skipped: "limit" as const } : {}),
    ...(rows.every((row) => row.void) ? { void: rows[0]?.void } : {}),
    ...(rows.some((row) => row.firstTry) ? { firstTry: sumFirstTry(rows) } : {}),
    passes,
    failures: [...new Set(rows.flatMap((row) => row.failures))],
    turns: sum("turns"),
    costUsd: sum("costUsd"),
    workitVersion: first.workitVersion,
    graderVersion: first.grade.graderVersion,
    ...(rows.some((row) => row.outsideChanges)
      ? { outsideChanges: rows.reduce((total, row) => total + (row.outsideChanges ?? 0), 0) }
      : {}),
    runs: rows,
  };
};

const writeSummary = (dir: string, offDisk: readonly OffDiskRefusal[] = []): void => {
  if (!existsSync(dir)) return;
  const byCase = new Map<string, RunResult[]>();
  for (const name of readdirSync(dir)
    .filter((each) => each.endsWith(".json") && each !== "summary.json")
    .toSorted()) {
    const result = readResult(path.join(dir, name));
    if (!result) continue;
    byCase.set(result.case, [...(byCase.get(result.case) ?? []), result]);
  }
  const rows = [...byCase.values()].map((runs) =>
    caseRow(runs.toSorted((a, b) => (a.run ?? 1) - (b.run ?? 1))),
  );
  const skipped = rows.filter((row) => row.skipped).length;
  const voided = rows.filter((row) => row.void).length;
  const refused = offDisk
    .filter((entry) => entry.dir === dir)
    .map(({ case: id, run, rule, kinds }) => ({
      case: id,
      ...(run && run > 1 ? { run } : {}),
      rule,
      kinds,
    }));
  writeJson(path.join(dir, "summary.json"), {
    passed: rows.filter((row) => row.pass).length,
    total: rows.length,
    ...(skipped > 0 ? { skipped } : {}),
    ...(voided > 0 ? { void: voided } : {}),
    firstTry: sumFirstTry(rows),
    ...(rows.some((row) => row.outsideChanges)
      ? { outsideChanges: rows.reduce((total, row) => total + (row.outsideChanges ?? 0), 0) }
      : {}),
    ...(refused.length > 0 ? { refused } : {}),
    cases: rows,
  });
  // Results are committed, so they must pass the repo's format check as written.
  const oxfmt = path.join(REPO, "node_modules", ".bin", "oxfmt");
  if (existsSync(oxfmt))
    spawnSync(oxfmt, [dir], { cwd: REPO, stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
};

const RELOGIN: Record<Host, string> = {
  "claude-code": "run `claude`, then /login",
  opencode: "run `opencode auth login` (or reconnect the OpenCode console)",
};

const line = (status: string, result: RunResult): string => {
  if (result.void === "paid")
    return `void (paid) ${result.case}: ${result.grade.failures[0]?.detail}`;
  if (result.void === "contract")
    return `void (contract) ${result.case}: ${result.grade.failures[0]?.detail}\n    never a pass or a fail: the run did not test this checkout's text`;
  if (result.void)
    return `void (auth) ${result.case}: ${result.grade.failures[0]?.detail ?? "the host's login failed"}\n    re-login: ${RELOGIN[result.host ?? "claude-code"]}, then rerun; a void run is never a pass or a fail`;
  if (result.skipped)
    return `skipped (limit) ${result.case}${(result.limits ?? [])
      .map((limit) => `\n    ${passedOver(limit)}`)
      .join("")}`;
  const cost = result.usage.costUsd === null ? "" : ` $${result.usage.costUsd.toFixed(3)}`;
  const turns = result.usage.turns === null ? "" : ` ${result.usage.turns} turns`;
  const via = result.providerModel ? ` (${result.providerModel})` : "";
  const why = result.grade.failures
    .map((failure) => `\n    ${failure.rule}: ${failure.detail}`)
    .join("");
  return `${status} ${result.case}${via}${turns}${cost}${why}`;
};

const replay = (
  cases: EvalCase[],
  results: string,
  name: string | undefined,
  check: boolean,
  print: (text: string) => void,
): number => {
  const byId = new Map(cases.map((spec) => [spec.id, spec]));
  const dirs = name
    ? [modelDir(results, name)]
    : existsSync(results)
      ? readdirSync(results).map((each) => path.join(results, each))
      : [];
  let drift = 0;
  for (const dir of dirs.filter((each) => existsSync(each))) {
    for (const file of readdirSync(dir).filter((each) => each.endsWith(".transcript.jsonl"))) {
      const base = file.slice(0, -".transcript.jsonl".length);
      const id = base.replace(RUN_SUFFIX, "");
      const spec = byId.get(id);
      const json = path.join(dir, `${base}.json`);
      const stored = readResult(json);
      if (!spec || !stored) {
        print(`skip ${path.basename(dir)}/${base}: no case or no result`);
        continue;
      }
      // A limited run was never graded; re-grading its stub could turn it into a pass.
      // An outside write fails the run whatever its transcript says.
      if (stored.skipped || stored.void || stored.outsideWrite || stored.refused) continue;
      const leg = legModels(
        stored.host ?? "claude-code",
        stored.model,
        stored.provider && {
          name: stored.provider,
          model:
            stored.providerModel ??
            providersFor(stored.model)[stored.provider === "go" ? 1 : 0].model,
        },
      );
      const fresh = grade(readFileSync(path.join(dir, file), "utf8"), forLeg(spec, leg));
      if (JSON.stringify(fresh) === JSON.stringify(stored.grade)) continue;
      drift += 1;
      print(
        `drift ${path.basename(dir)}/${base}: ${stored.grade.pass ? "pass" : "fail"} -> ${fresh.pass ? "pass" : "fail"}`,
      );
      if (!check) writeJson(json, { ...stored, grade: fresh });
    }
    if (!check) writeSummary(dir);
  }
  print(`replay: ${drift} grade(s) ${check ? "drifted" : "rewritten"}`);
  return check && drift > 0 ? 1 : 0;
};

const USAGE =
  "usage: bun scripts/eval/run.ts [--tier smoke|full] [--cases a,b] [--budget-runs n] [--repeat n] [--gate first-try] [--force]   # free OpenCode models by default ($0)\n" +
  "       bun scripts/eval/run.ts --host opencode [--models opencode/<m>-free,commandcode/<m>:free | --model <m>] [--model <m> --provider go]\n" +
  "       bun scripts/eval/run.ts [--host claude-code] --model <model> [the flags above]\n" +
  "       bun scripts/eval/run.ts --against <checkout> [the flags above but --gate]: each case on both builds in turn, same model\n" +
  "       bun scripts/eval/run.ts --replay [--host claude-code|opencode] [--model <model>] [--check]\n" +
  "       bun scripts/eval/run.ts --tripwire-discard\n" +
  "       --unconfined: run shell-wrapper cases with detection only when write confinement (Landlock) is off";

const BINS: Record<Host, string> = { "claude-code": "claude", opencode: "opencode" };

export const main = async (
  argv: string[],
  print: (text: string) => void = console.log,
): Promise<number> => {
  if (argv[0] === PROBE_FLAG) {
    print(JSON.stringify(probe()));
    return 0;
  }
  if (argv[0] === HOOK_FLAG) {
    const decision = readOnlyCdHook(readFileSync(0, "utf8"));
    if (decision) print(decision);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        host: { type: "string" },
        model: { type: "string" },
        models: { type: "string" },
        against: { type: "string" },
        tier: { type: "string", default: "smoke" },
        cases: { type: "string" },
        "budget-runs": { type: "string", default: "3" },
        repeat: { type: "string", default: "1" },
        gate: { type: "string" },
        provider: { type: "string" },
        force: { type: "boolean", default: false },
        replay: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        bin: { type: "string" },
        "plugin-dir": { type: "string" },
        "timeout-s": { type: "string", default: "300" },
        // Test seam: the account home whose Workit files are guarded and whose host login is linked.
        "real-home": { type: "string" },
        "tripwire-discard": { type: "boolean", default: false },
        // Test seam: how often a running host's restored set is re-checked.
        "watch-ms": { type: "string", default: "2000" },
        // Test seam: "off" skips write confinement as if Landlock were missing.
        confine: { type: "string", default: "auto" },
        unconfined: { type: "boolean", default: false },
        results: { type: "string" },
        "cases-dir": { type: "string", default: path.join(REPO, "evals", "cases") },
        help: { type: "boolean", default: false },
      },
      strict: true,
    });
  } catch (error) {
    print(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values } = parsed;
  if (values.help) {
    print(USAGE);
    return 0;
  }
  // Default to the free OpenCode leg when neither --host nor --model is named,
  // so a bare bench run costs nothing; `--model <m>` alone keeps claude-code.
  const host = (values.host ?? (values.model ? "claude-code" : "opencode")) as Host;
  if (host !== "claude-code" && host !== "opencode") {
    print(USAGE);
    return 2;
  }
  const cases = loadCases(path.resolve(values["cases-dir"]));
  const against = values.against === undefined ? null : path.resolve(values.against);
  // A comparison is no result to commit: it goes to the ignored dir unless told otherwise.
  const results = path.resolve(
    values.results ??
      (against
        ? path.join(REPO, ".workit-evaluation", "against", String(Date.now()))
        : path.join(REPO, "evals", "results")),
  );
  if (values.replay)
    return replay(
      cases,
      results,
      values.model && resultName(host, values.model),
      values.check,
      print,
    );

  const budget = Number(values["budget-runs"]);
  const repeat = Number(values.repeat);
  const tier = values.tier as Tier;
  const settling = values["tripwire-discard"];
  const providers = host === "opencode" && !settling ? providersOf(values) : [];
  if (typeof providers === "string") {
    print(`${providers}; nothing runs`);
    return 2;
  }
  if (against && !existsSync(pluginOf(host, against))) {
    print(`--against ${against}: no Workit checkout (${pluginOf(host, against)} is missing)`);
    return 2;
  }
  if (
    (!values.model && host !== "opencode" && !settling) ||
    (values.models !== undefined && host !== "opencode") ||
    (against !== null && values.gate !== undefined) ||
    (values.gate !== undefined && values.gate !== "first-try") ||
    (values.provider !== undefined && values.provider !== "free" && values.provider !== "go") ||
    !Number.isInteger(repeat) ||
    repeat < 1 ||
    (tier !== "smoke" && tier !== "full") ||
    !Number.isInteger(budget) ||
    budget < 0
  ) {
    print(USAGE);
    return 2;
  }
  // A real account file that exists but cannot be read would leave the set short: nothing runs.
  let privateSet: PrivateSet = new Map();
  const reachable: PrivateSet = new Map();
  const origins: Origins = new Map();
  if (!settling)
    try {
      privateSet = privateStrings(
        path.resolve(values["real-home"] ?? accountHome()),
        workitVocabulary(REPO),
        values["real-home"] ? undefined : process.env,
        origins,
      );
      const home = path.resolve(values["real-home"] ?? accountHome());
      const from = { to: origins, home: "~" };
      for (const value of accountIds(home, host, from)) reachable.set(value, "account id");
      for (const value of hostCredentials(home, host, from))
        reachable.set(value, "host credential");
    } catch (error) {
      if (!(error instanceof PrivateSetUnreadable)) throw error;
      print(`private set: cannot read ${error.message}; fix or remove it, nothing runs`);
      return 4;
    }
  const opts: Options = {
    host,
    // A run over the free list is stored under `opencode-free`; each result names its model.
    model: values.model ?? "free",
    bin: values.bin ?? BINS[host],
    checkout: REPO,
    guarded: new Set(),
    checkouts: against ? [REPO, against] : [REPO],
    commandcode: providers.some(({ model }) => model.startsWith("commandcode/"))
      ? commandcodePlugin(path.resolve(values["real-home"] ?? accountHome()))
      : null,
    pluginDir: path.resolve(values["plugin-dir"] ?? pluginOf(host)),
    timeoutMs: Number(values["timeout-s"]) * 1000,
    results,
    providers,
    limits: [],
    guard: values["real-home"]
      ? guardFor(path.resolve(values["real-home"]))
      : guardFor(accountHome(), process.env),
    realHome: path.resolve(values["real-home"] ?? accountHome()),
    account: accountOf(path.resolve(values["real-home"] ?? accountHome())),
    privateSet,
    reachable,
    origins,
    salt: randomBytes(16).toString("hex"),
    unreadLogins: [],
    roots: [],
    tripwire: tripwireBase(path.resolve(values["real-home"] ?? accountHome())),
    snapshot: null,
    watchMs: Number(values["watch-ms"]),
    confinement: { on: false, reason: "not checked yet" },
    confineMode: values.confine === "off" ? "off" : "auto",
    unconfined: values.unconfined,
    stop: null,
    keepJournal: false,
    offDisk: [],
    otherChanges: 0,
    child: null,
    carried: [],
  };
  opts.roots = benchRoots(opts);
  const ids = values.cases?.split(",").filter(Boolean) ?? [];
  const selected = selectCases(cases, tier, ids);
  // A gate over nothing proves nothing: an empty selection never reaches "pass".
  if (selected.length === 0 && !settling) {
    print(
      `no case selected: --tier ${tier}${ids.length > 0 ? ` --cases ${ids.join(",")}` : ""} matches nothing (a full-tier case needs --tier full); nothing runs`,
    );
    return 2;
  }
  return tripwired(
    opts,
    print,
    async () =>
      against
        ? compare(opts, print, { against, selected, repeat, budget })
        : bench(opts, print, {
            selected,
            repeat,
            budget,
            force: values.force,
            gate: values.gate === "first-try",
          }),
    { discard: values["tripwire-discard"] },
  );
};

/**
 * Hold the tripwire around `run`: take the lock, settle or report a leftover
 * journal, arm the in-memory snapshot (printing its digest on the user's
 * terminal) and write the crash journal; drop it at the end.
 */
const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** `holdTripwire`, with a path the tripwire refuses (not a real dir it owns) turned into exit 4. */
const tripwired = async (
  opts: Options,
  print: (text: string) => void,
  run: () => Promise<number>,
  settleFlags: { discard: boolean },
): Promise<number> => {
  try {
    return await holdTripwire(opts, print, run, settleFlags);
  } catch (error) {
    if (!(error instanceof TripwireRefused)) throw error;
    print(`tripwire: ${error.message}; nothing was created or removed there, and nothing runs`);
    return 4;
  }
};

/** The commit this runner's checkout is at, for the drop record; null when git cannot say. */
const runnerHead = (): string | null => {
  const run = spawnSync("git", ["-C", import.meta.dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return run.status === 0 ? run.stdout.trim() || null : null;
};

const holdTripwire = async (
  opts: Options,
  print: (text: string) => void,
  run: () => Promise<number>,
  settleFlags: { discard: boolean },
): Promise<number> => {
  // Every drop leaves a line in drops.jsonl, printed here too.
  const drop = (reason: DropReason): void => {
    const record = dropJournal(opts.tripwire, reason, runnerHead());
    if (record) print(`tripwire: journal drop recorded in ${opts.tripwire}/drops.jsonl: ${record}`);
  };
  const bad = ensureBase(opts.tripwire);
  if (bad) {
    print(`tripwire: ${bad}; nothing runs`);
    return 4;
  }
  const strange: string[] = [];
  const holder = acquire(opts.tripwire, strange);
  for (const entry of strange)
    print(`tripwire: left alone in holders/, not a runner's lock file: ${entry}`);
  if (holder !== null) {
    print(
      `another bench run (pid ${holder}) holds the tripwire at ${opts.tripwire}: two runs would report each other's changes. Wait for it, or stop it.`,
    );
    return 4;
  }
  try {
    // A dead runner's worlds (its login copies included) go first.
    const swept = await sweepWorlds();
    for (const dir of swept.removed) print(`tripwire: removed a dead bench run's world ${dir}`);
    for (const why of swept.failed)
      print(`tripwire: could not remove a dead bench run's world: ${why}`);
    if (settleFlags.discard) {
      drop("a-discard");
      print("tripwire: the leftover journal is dropped; nothing else was touched");
      return 0;
    }
    const left = inspectJournal(opts.tripwire, opts.guard);
    if (left && left.problems.length === 0 && left.findings.length === 0) {
      print(
        `tripwire: a leftover journal (digest ${left.digest}): nothing differs from the real files; dropped`,
      );
      drop("b-leftover-unchanged");
    } else if (left) {
      print(
        [
          "LEFTOVER: real Workit files differ from the journal a bench run left (it changed them, or ended without its check). Nothing was written and no run starts.",
          ...left.problems.map((problem) => `  ${problem}`),
          ...findingLines(left.findings),
          `  journal digest ${left.digest ?? "none"}: proves nothing unless it equals the \`tripwire armed\` line the stopped run printed`,
          "  once the real files are as you want them, the next start drops it; or drop it now with --tripwire-discard",
        ].join("\n"),
      );
      return 3;
    }
    opts.snapshot = armSnapshot(opts.guard);
    print(`tripwire armed: ${opts.snapshot.files} files, digest ${opts.snapshot.digest}`);
    writeJournal(opts.tripwire, opts.snapshot);
    // The handler only flags the stop and kills the host's group; the normal
    // unwind checks against memory, removes the world and drops the journal.
    // A second signal exits at once and leaves the journal for the next start.
    const onSignal = (signal: NodeJS.Signals): void => {
      if (opts.stop) process.exit(SIGNAL_EXIT[signal] ?? 1);
      opts.stop = signal;
      killGroup(opts.child);
    };
    for (const signal of SIGNALS) process.on(signal, onSignal);
    try {
      let code = 1;
      let thrown: { error: unknown } | null = null;
      try {
        code = await run();
      } catch (error) {
        thrown = { error };
      }
      // One more look before the journal goes: a change after the last run's
      // check (a run that threw had its own, in `runCase`) is otherwise never seen. No host is
      // alive, so the policy is the bench's: confined or not.
      const late = opts.keepJournal ? null : checkSnapshot(opts.snapshot);
      if (late) {
        const { other, own } = splitTrip(opts, opts.confinement.on, late);
        if (other) {
          opts.otherChanges += tripCount(other);
          print(otherChange(other, "late"));
        }
        if (own) {
          opts.keepJournal = true;
          code = 3;
          print(
            [
              `STOPPED: real Workit files changed after the last run's check. Nothing was put back. ${tripDetail(own, "none (no run was under way)")}`,
              ...findingLines(own.findings),
            ].join("\n"),
          );
        }
      }
      if (opts.keepJournal)
        print(
          `tripwire: real Workit files changed, so the journal stays at ${opts.tripwire}/journal as your recovery copy`,
        );
      else drop("c-run-end");
      if (thrown) throw thrown.error;
      return opts.stop ? (SIGNAL_EXIT[opts.stop] ?? 1) : code;
    } finally {
      for (const signal of SIGNALS) process.off(signal, onSignal);
    }
  } finally {
    release(opts.tripwire);
  }
};

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Check and print once per bench start what confines its hosts. */
const confineBench = (opts: Options, print: (text: string) => void): void => {
  if (opts.confineMode === "off") opts.confinement = { on: false, reason: "--confine off" };
  else {
    const { dirs, files } = writeRules(opts, null);
    opts.confinement = checkConfinement(opts.tripwire, runnerIdentity(), dirs, files, {
      dirs: readRules(opts),
      secret: opts.realHome,
    });
  }
  print(confinementLine(opts.confinement));
};

/** One run, printed as it ends: its result, or the exit code that stops the bench. */
const reportedRun = async (
  spec: EvalCase,
  key: string,
  version: string,
  opts: Options,
  run: number,
  print: (text: string) => void,
): Promise<RunResult | number> => {
  // A signal is handled when the runner reaches its event loop: give it the chance.
  await new Promise((resolve) => setImmediate(resolve));
  if (opts.stop) return stopped(opts, null, print);
  let ran: Awaited<ReturnType<typeof runCase>>;
  const known = opts.limits.length;
  try {
    ran = await runCase(spec, key, version, opts, run);
  } catch (error) {
    if (!(error instanceof RunThrew)) throw error;
    if (error.other) print(otherChange(error.other, "threw"));
    if (error.trip)
      print(
        [
          `STOPPED: ${spec.id} changed real Workit files outside its world, then the runner failed (its error follows). Nothing was put back; no further run starts. ${tripDetail(error.trip, "none (the failed run writes no result)")}`,
          ...findingLines(error.trip.findings),
        ].join("\n"),
      );
    throw error.cause;
  }
  const { result, trip, hits, refusedKinds, other } = ran;
  if (other) print(otherChange(other));
  if (!result) return stopped(opts, trip, print);
  // A skipped result names every model itself.
  if (!result.skipped)
    for (const limit of opts.limits.slice(known)) print(`passed over ${passedOver(limit)}`);
  if (result.refused === "private_content")
    opts.offDisk.push({
      dir: modelDir(opts.results, resultName(opts.host, opts.model)),
      case: result.case,
      ...(result.run ? { run: result.run } : {}),
      rule: "private_content",
      kinds: refusedKinds ?? [],
    });
  print(line(result.grade.pass ? "pass" : "FAIL", result));
  if (hits && hits.length > 0)
    print(
      [
        "    where (shown here only, in no file; no value is shown; an id is salted per bench start: equal ids are one value):",
        ...hits.map((hit) => `      ${hit}`),
      ].join("\n"),
    );
  if (opts.carried.length > 0)
    print(
      `    the host refreshed its login by rename; written back to ${opts.carried.splice(0).join(", ")}`,
    );
  if (!result.outsideWrite && result.void !== "paid") return result;
  writeSummary(modelDir(opts.results, resultName(opts.host, opts.model)), opts.offDisk);
  if (result.void === "paid") {
    print("STOPPED: no further run starts, so that none can cost anything; find out why first.");
    return PAID_EXIT;
  }
  print(
    [
      `STOPPED: ${spec.id} changed real Workit files outside its world. Nothing was put back; no further run starts.`,
      ...findingLines(trip?.findings ?? []),
    ].join("\n"),
  );
  return 3;
};

/** The bench stopped because a run asked for a paid model, or cost something. */
const PAID_EXIT = 5;

const offDiskLines = (opts: Options): string[] =>
  opts.offDisk.length === 0
    ? []
    : [
        `kept off disk: ${opts.offDisk.length} run(s) refused (private_content): ${opts.offDisk
          .map(
            (each) =>
              `${each.case}${each.run && each.run > 1 ? ` run ${each.run}` : ""} [${each.kinds.join(", ")}]`,
          )
          .join("; ")}`,
      ];

type Arm = "a" | "b";

/**
 * `--against`: each case on both builds in turn (A the other checkout, B this
 * one), so a slow hour or a limit meets both alike. A pair counts only when
 * both runs were graded on the same model: when the next free model takes over
 * between them, the older run is done again on it.
 */
const compare = async (
  opts: Options,
  print: (text: string) => void,
  {
    against,
    selected,
    repeat,
    budget,
  }: { against: string; selected: EvalCase[]; repeat: number; budget: number },
): Promise<number> => {
  confineBench(opts, print);
  const { host, pluginDir, results } = opts;
  const build = (checkout: string, plugin: string, arm: Arm) => ({
    checkout,
    pluginDir: plugin,
    results: path.join(results, arm),
    version: workitVersion(host, checkout),
  });
  const builds = {
    a: build(against, pluginOf(host, against), "a"),
    b: build(REPO, pluginDir, "b"),
  };
  const use = (arm: Arm): void => {
    const { version: _version, ...own } = builds[arm];
    Object.assign(opts, own);
  };
  print(`A: ${builds.a.version} (${against})\nB: ${builds.b.version} (this checkout)`);
  // Both builds stand before the first run: a pair never waits for one, and a broken one costs no run.
  for (const arm of ["a", "b"] as const) {
    use(arm);
    ensurePlugin(opts);
  }
  const cases = selected.filter((spec) => appliesTo(spec, host));
  const wanted = cases.length * repeat;
  const pairs: Pair[] = [];
  const lost: string[] = [];
  let runs = 0;
  let limited = false;
  /** The pair's two results, or why it has none; an exit code stops the bench. */
  const runPair = async (
    spec: EvalCase,
    run: number,
  ): Promise<Record<Arm, RunResult> | { why: string; limited: boolean } | number> => {
    const done: Partial<Record<Arm, RunResult>> = {};
    let arm: Arm = "a";
    for (;;) {
      if (runs >= budget) return { why: "budget spent", limited: false };
      use(arm);
      runs += 1;
      const { version } = builds[arm];
      const result = await reportedRun(
        spec,
        cacheKey(spec, opts.model, version),
        version,
        opts,
        run,
        print,
      );
      if (typeof result === "number") return result;
      const why = result.skipped ?? result.void ?? result.refused;
      if (why) return { why: `${arm.toUpperCase()} ${why}`, limited: result.skipped !== undefined };
      done[arm] = result;
      const { a, b } = done;
      if (a && b && a.providerModel === b.providerModel) return { a, b };
      arm = arm === "a" ? "b" : "a";
    }
  };
  for (let run = 1; run <= repeat && !limited; run += 1)
    for (const spec of cases) {
      // Half a pair shows nothing: none starts that the budget cannot end.
      if (limited || runs + 2 > budget) break;
      const pair = await runPair(spec, run);
      if (typeof pair === "number") return pair;
      if ("why" in pair) {
        lost.push(`${spec.id} run ${run} (${pair.why})`);
        limited = pair.limited;
        continue;
      }
      const { a, b } = pair;
      pairs.push({
        case: spec.id,
        run,
        model: b.providerModel ?? opts.model,
        a: a.grade.pass,
        b: b.grade.pass,
      });
      print(
        `pair ${spec.id} run ${run}: A ${a.grade.pass ? "pass" : "FAIL"}, B ${b.grade.pass ? "pass" : "FAIL"}`,
      );
    }
  for (const arm of ["a", "b"] as const)
    writeSummary(modelDir(builds[arm].results, resultName(host, opts.model)), opts.offDisk);
  writeJson(path.join(results, "against.json"), {
    builds: { a: builds.a.version, b: builds.b.version },
    ...pairStats(pairs),
    list: pairs,
  });
  for (const text of pairLines(pairs)) print(text);
  if (lost.length > 0) print(`pairs lost, not counted: ${lost.join(", ")}`);
  for (const text of offDiskLines(opts)) print(text);
  if (limited) print("skipped: limit; no free model is left, and no paid one is called");
  if (pairs.length < wanted)
    print(
      `incomplete: ${pairs.length} of ${wanted} pair(s), ${runs} run(s) of --budget-runs ${budget}`,
    );
  print(`results: ${results}`);
  return pairs.length > 0 && pairs.length === wanted ? 0 : 1;
};

/** Every selected case, `repeat` runs each, under the tripwire `main` holds. */
const bench = async (
  opts: Options,
  print: (text: string) => void,
  {
    selected,
    repeat,
    budget,
    force,
    gate = false,
  }: {
    selected: EvalCase[];
    repeat: number;
    budget: number;
    force: boolean;
    /** `--gate first-try`: a firstTry case runs 5 times and needs all 5; any other case must not drop against the committed summary. */
    gate?: boolean;
  },
): Promise<number> => {
  const { host } = opts;
  confineBench(opts, print);
  const models = opts.providers.map((provider) => provider.model);
  const version = workitVersion(host);
  const label = host === "opencode" ? `opencode ${opts.model}` : opts.model;
  const dir = modelDir(opts.results, resultName(host, opts.model));
  let runs = 0;
  let failed = 0;
  const limited: string[] = [];
  const voided: string[] = [];
  const otherText: string[] = [];
  const otherModel: string[] = [];
  const skipped: string[] = [];
  const notApplicable: string[] = [];
  const drops: string[] = [];
  const gateFailed: string[] = [];
  const counts: { firstTry?: FirstTry }[] = [];
  const baseline = gate ? committedSummary(dir) : new Map<string, Row>();
  for (const spec of selected) {
    if (!appliesTo(spec, host === "opencode" ? "opencode" : "claude-code")) {
      notApplicable.push(spec.id);
      print(`n/a ${spec.id}: the case applies to ${spec.hosts?.join(", ")} only`);
      continue;
    }
    const strict = gate && spec.firstTry === true;
    const times = strict ? Math.max(repeat, FIRST_TRY_RUNS) : repeat;
    const needed = strict ? times : passesNeeded(times);
    const key = cacheKey(spec, host === "opencode" ? models.join(",") : opts.model, version);
    // Runs past this --repeat belong to an older invocation: they would skew the two-thirds rule.
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      const match = /^(.+)\.run(\d+)\.(json|transcript\.jsonl)$/u.exec(name);
      if (match?.[1] === spec.id && Number(match[2]) > times) rmSync(path.join(dir, name));
    }
    const outcomes: RunResult[] = [];
    for (let run = 1; run <= times; run += 1) {
      const cached = readResult(path.join(dir, `${runBase(spec.id, run)}.json`));
      if (!force && cached?.key === key && !cached.skipped && !cached.void) {
        outcomes.push(cached);
        print(line(cached.grade.pass ? "cached pass" : "cached FAIL", cached));
        continue;
      }
      if (runs >= budget) break;
      // With every provider at its limit the case is recorded skipped without a run.
      const callsModel = host !== "opencode" || opts.providers.length > 0;
      if (callsModel && runs === 0) ensurePlugin(opts);
      if (callsModel) runs += 1;
      const ran = await reportedRun(spec, key, version, opts, run, print);
      if (typeof ran === "number") return ran;
      outcomes.push(ran);
    }
    if (outcomes.length < times) {
      skipped.push(spec.id);
      continue;
    }
    const graded = outcomes.filter((result) => !result.skipped && !result.void);
    if (graded.length === 0) {
      const why = outcomes.find((result) => result.void)?.void;
      (why === "contract" ? otherText : why ? voided : limited).push(spec.id);
      continue;
    }
    counts.push(...graded.map((result) => ({ firstTry: result.grade.firstTry })));
    const passes = graded.filter((result) => result.grade.pass).length;
    const pass = passes >= needed;
    if (!pass) failed += 1;
    if (strict && !pass) gateFailed.push(spec.id);
    const before = baseline.get(spec.id);
    if (gate && !strict && !pass && before?.pass) {
      const same = ranOn(before, opts.model) === ranOn(caseRow(graded), opts.model);
      (same ? drops : otherModel).push(spec.id);
    }
    if (times > 1)
      print(
        `${pass ? "pass" : "FAIL"} ${spec.id}: ${passes} of ${times} run(s) passed (needs ${needed})${strict ? ", first-try gate" : ""}`,
      );
  }
  writeSummary(dir, opts.offDisk);
  print(
    `${label} @ ${version}: ${runs} model run(s), ${failed} failed of ${selected.length - skipped.length - limited.length} graded${opts.confinement.on ? "" : `; write confinement off (${opts.confinement.reason}): detection only`}${opts.otherChanges > 0 ? `; ${opts.otherChanges} outside change(s) by another process, reported above` : ""}`,
  );
  for (const text of offDiskLines(opts)) print(text);
  print(`first try: ${firstTryRate(sumFirstTry(counts))}`);
  if (notApplicable.length > 0)
    print(`n/a: ${notApplicable.length} case(s) apply to another leg: ${notApplicable.join(", ")}`);
  if (limited.length > 0)
    print(
      `skipped (limit): ${limited.length} case(s) not graded, every provider reported its limit: ${limited.join(", ")}`,
    );
  if (voided.length > 0)
    print(
      `void (auth): ${voided.length} case(s) never reached the model, the host's login failed: ${voided.join(", ")}\n    re-login: ${RELOGIN[host]}, then rerun`,
    );
  if (otherText.length > 0)
    print(
      `void (contract): ${otherText.length} case(s) did not test this checkout's contract: ${otherText.join(", ")}`,
    );
  if (otherModel.length > 0)
    print(
      `not compared: ${otherModel.length} failing case(s) passed on another model in the committed summary: ${otherModel.join(", ")}`,
    );
  // Every selected case n/a on this leg, or none graded: the gate has nothing to pass on.
  const graded =
    selected.length -
    notApplicable.length -
    skipped.length -
    limited.length -
    voided.length -
    otherText.length;
  const gatePass =
    gateFailed.length === 0 &&
    drops.length === 0 &&
    voided.length === 0 &&
    otherText.length === 0 &&
    limited.length === 0 &&
    skipped.length === 0 &&
    graded > 0;
  if (gate)
    print(
      `gate first-try: ${gatePass ? "pass" : "FAIL"}; firstTry cases short of ${FIRST_TRY_RUNS} of ${FIRST_TRY_RUNS}: ${gateFailed.join(", ") || "none"}; drops against the committed summary: ${drops.join(", ") || "none"}${graded > 0 ? "" : "; no case was graded on this leg"}`,
    );
  if (skipped.length > 0)
    print(
      `incomplete: ${skipped.length} case(s) not run, budget spent (--budget-runs ${budget}): ${skipped.join(", ")}`,
    );
  if (runs > 0)
    print(`results: ${path.relative(REPO, dir) || dir}; commit them with the change they measure`);
  if (gate) return gatePass ? 0 : 1;
  return failed + limited.length + voided.length + otherText.length > 0 ? 1 : 0;
};

/** The runs a firstTry case needs under `--gate first-try`, every one passing. */
const FIRST_TRY_RUNS = 5;

/** The models a case's runs used, as one word: two rows compare only when it is the same. */
const ranOn = (row: Row & { runs?: Row[] }, model: string): string => {
  const used = (each: Row): string =>
    each.providerModel ??
    (each.provider ? providersFor(model)[each.provider === "go" ? 1 : 0].model : model);
  return [...new Set((row.runs ?? [row]).map(used))].toSorted().join(",");
};

/** Each case's row in the committed `summary.json` of this result dir (HEAD), the baseline a gate compares with. */
const committedSummary = (dir: string): Map<string, Row> => {
  const rel = path.relative(REPO, path.join(dir, "summary.json"));
  try {
    const summary = JSON.parse(out(REPO, "show", `HEAD:${rel}`)) as {
      cases?: Row[];
    };
    return new Map((summary.cases ?? []).map((row) => [row.case, row]));
  } catch {
    return new Map();
  }
};

const OTHER_WHEN = {
  run: "the run goes on, its result is written and the next bench starts",
  late: "it came after the last run's check, so no result records it, and the next bench starts",
  threw: "the run threw, so no result records it; this change stops nothing",
} as const;

/**
 * The report of a change another process made (`notOurs`): what changed and
 * where the copy taken at arm is, for the terminal: during a run (which goes
 * on), at the last check after the last run, or when a run threw.
 */
const otherChange = (trip: Trip, when: "run" | "late" | "threw" = "run"): string =>
  [
    `outside change, not this bench's: write confinement was on, so this change was made by another process; ${OTHER_WHEN[when]}. ${[
      trip.reported.added.length > 0 ? `added ${trip.reported.added.join(", ")}` : "",
      trip.reported.changed.length > 0 ? `changed ${trip.reported.changed.join(", ")}` : "",
      trip.reported.missing.length > 0 ? `missing ${trip.reported.missing.join(", ")}` : "",
      trip.findings.length > 0
        ? "nothing was put back; a file's copy from the bench start stays in the journal until this bench ends:"
        : "",
    ]
      .filter(Boolean)
      .join("; ")}`,
    ...findingLines(trip.findings.map((finding) => ({ ...finding, commands: [] }))),
  ].join("\n");

/** A signal stopped the bench: say what the tripwire found; `tripwired` exits with the signal's code. */
const stopped = (opts: Options, trip: Trip | null, print: (text: string) => void): number => {
  print(
    [
      `STOPPED by ${opts.stop}: ${trip ? tripDetail(trip, "none (the interrupted run writes no result)") : "no real Workit file changed"}`,
      ...findingLines(trip?.findings ?? []),
    ].join("\n"),
  );
  return SIGNAL_EXIT[opts.stop ?? ""] ?? 1;
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
