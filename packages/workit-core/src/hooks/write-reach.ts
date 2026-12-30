// Can a tool call reach a guarded path (one of the state dir's STATE_STORES, a
// ledger, a config dir)? The launchers' cheap test before the runtime loads
// (ruling hook-reach-2026-11-13): in a checkout with no task store, a write the registry guard (write-gate.ts) may deny goes to the
// runtime, and every other write is answered by the launcher. The gate reads
// literal paths, so this reads every word as one. The Codex launcher imports this module as its own chunk; the
// Claude Code launcher (bin/workit-hook.mjs) carries the region between the
// markers as plain JavaScript, held equal after type erasure by
// test/workit-core/hooks/write-reach.test.ts.
import { existsSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDir, folderStoreDir, stateDir, userHome } from "../core/workit-paths.mjs";

/** The guarded dirs and what a shell expands, as the hook process sees them. */
export type ReachDirs = {
  state: string;
  configs: string[];
  home: string;
  env: Record<string, string | undefined>;
  fold: boolean;
};

/** The core/workit-paths.mjs builders the guarded dirs come from. */
type ReachPaths = {
  configDir: (env: NodeJS.ProcessEnv) => string;
  stateDir: (env: NodeJS.ProcessEnv) => string;
  userHome: (env: NodeJS.ProcessEnv) => string;
};

// write-reach:begin
/** `<git-common-dir>/workit` (or `<state>/folders/<slug>`, or an older `<dir>/.workit`, outside git) holds tasks. */
const hasTaskStore = (cwd: string): boolean => {
  try {
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const dotGit = path.join(dir, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
          if (!target) return true;
          gitDir = path.resolve(dir, target);
          const common = path.join(gitDir, "commondir");
          if (existsSync(common))
            gitDir = path.resolve(gitDir, readFileSync(common, "utf8").trim());
        }
        const store = path.join(gitDir, "workit");
        return (
          existsSync(path.join(store, "tasks")) || existsSync(path.join(store, "task-index.json"))
        );
      }
      if (
        existsSync(path.join(dir, ".workit")) ||
        existsSync(path.join(folderStoreDir(dir, process.env), "tasks"))
      )
        return true;
      if (path.dirname(dir) === dir) return false;
    }
  } catch {
    return true;
  }
};

/**
 * What only Workit writes in its state dir, by path below it: `*` stands for any
 * rest of a name, `#` for a number. write-gate.ts refuses a write to one or into
 * it by this list too; crates/wk-core/src/hook/prefilter.rs holds a copy
 * (hook-prefilter-fixture.test.ts compares them).
 */
const STATE_STORES = [
  "issued*",
  "approvals",
  "verdicts",
  "agent-stamps",
  "agent-handoffs",
  "hook-denials",
  "hook-denials.spool",
  "hook-denials.spool.#",
  "hook-denials.spool.#.#",
  "workit.db",
  "workit.db-wal",
  "workit.db-shm",
  "threads.db",
  "threads.db-wal",
  "threads.db-shm",
  "index.db",
  "index.db-wal",
  "index.db-shm",
  "folders/*/ledger",
  "folders/*/store.db",
  "folders/*/store.db-wal",
  "folders/*/store.db-shm",
  "folders/*/store.db-journal",
];
const STATE_STORE = new RegExp(
  `^(?:${STATE_STORES.join("|").replaceAll(".", "\\.").replaceAll("*", "[^/]*").replaceAll("#", "\\d+")})(?:/|$)`,
);
/** Whether `parts`, a path's steps below the state dir, lead to one of STATE_STORES or into it. */
const inStateStore = (parts: readonly string[]) => STATE_STORE.test(parts.join("/"));

/**
 * `text` as the mention rules read it: lower case, `/` between steps, no empty or
 * `.` step; as written and with quotes and backslashes gone (`work""spaces.json`),
 * each also with a line continued by a backslash joined, in JSON text too.
 */
const guardedForms = (text: string) => {
  const steps = (form: string) => form.toLowerCase().replace(/\/(?:\.?\/)+/g, "/");
  return [text, text.replace(/\\\r?\n|\\\\(?:\\r)?\\n/g, "")].flatMap((form) => [
    steps(form.replaceAll("\\", "/")),
    steps(form.replace(/['"\\]/g, "")),
  ]);
};

/** The guarded dirs' tests: `canon` a file's real path, `at` a guarded path or below it. */
const reachTests = (dirs: ReachDirs) => {
  const fold = (value: string) => (dirs.fold ? value.toLowerCase() : value);
  // write-gate.ts canonical: the nearest existing ancestor's real path, then the
  // rest; a dangling symlink on the way is followed to the file a write creates,
  // a relative one from its directory's real path.
  const canon = (file: string): string => {
    let dir = path.resolve(file);
    let rest = "";
    for (let hops = 0; ;) {
      try {
        return fold(path.join(realpathSync.native(dir), rest));
      } catch {
        let link: string | null = null;
        try {
          const to = readlinkSync(dir);
          let from = path.dirname(dir);
          try {
            from = realpathSync.native(from);
          } catch {
            // A directory not made yet: as spelled.
          }
          link = path.resolve(from, to);
        } catch {
          // Not a symlink: the next ancestor.
        }
        if (link !== null && hops++ <= 40) {
          dir = path.join(link, rest);
          rest = "";
        } else if (path.dirname(dir) === dir) return fold(path.resolve(file));
        else {
          rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
          dir = path.dirname(dir);
        }
      }
    }
  };
  const within = (parent: string, child: string) => {
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const state = canon(dirs.state);
  const configs = dirs.configs.map(canon);
  // `<git common dir>/workit`, `workit/ledger` or `workit/store.db*`: under `.git`, or a dir holding
  // HEAD and objects (a bare repository, `--separate-git-dir`; write-gate.ts inRepoLedger).
  const repoLedger = (file: string) =>
    [
      ...file.matchAll(
        /[\\/]workit(?:$|[\\/](?:ledger|store\.db(?:-wal|-shm|-journal)?)(?=[\\/]|$))/g,
      ),
    ].some(({ index }) => {
      const gitDir = file.slice(0, index);
      return (
        /(?:^|[\\/])\.git$/.test(gitDir) ||
        (existsSync(path.join(gitDir, "HEAD")) && existsSync(path.join(gitDir, "objects")))
      );
    });
  const at = (file: string) =>
    configs.some((dir) => within(dir, file)) ||
    (within(state, file) && inStateStore(path.relative(state, file).split(path.sep))) ||
    repoLedger(file);
  return { canon, at };
};

/** A `..` after a named step: from a symlink it climbs to another place than the text says. */
const climbs = (file: string) => /\/\.\.(?:\/|$)/.test(file.replace(/^(?:\.{1,2}\/+)+/, ""));

/** Whether an edit of `file` reaches a guarded path, by name or through a symlink. */
const fileReaches = (file: string, cwd: string, dirs: ReachDirs): boolean => {
  const { canon, at } = reachTests(dirs);
  return climbs(file) || at(canon(path.resolve(cwd, file)));
};

/** Whether shell `text` run in `cwd` may write a guarded path: one of its words names one. */
const mayReachWith = (text: string, cwd: string, dirs: ReachDirs): boolean => {
  const { canon, at } = reachTests(dirs);
  const joined = text.replace(/\\\r?\n/g, "");
  const bare = joined.replace(/['"\\]/g, "");
  // Left to the runtime: an ANSI-C quote, a brace list, and any path beside a guarded dir whose
  // own name holds a character the split below cuts at, or that is a Windows path (`bare` has
  // lost its separators).
  const BREAKS = /[\s;&|()<>=:,]/;
  if (
    /\$['"]/.test(text) ||
    /(?<!\$)\{[^\s{}]*,[^\s{}]*\}/.test(bare) ||
    [dirs.state, ...dirs.configs].some((dir) =>
      /^(?:[a-z]:|\\)/i.test(dir) ? /[\\/~]/.test(joined) : BREAKS.test(dir) && /[/~]/.test(bare),
    )
  )
    return true;
  const words = new Set(bare.split(/[\s;&|()<>=:,]+/).filter(Boolean));
  if (words.size > 64) return true;
  const home = dirs.env.HOME || dirs.home;
  const reaches = (word: string) =>
    climbs(word) ||
    at(
      canon(
        path.resolve(
          cwd,
          word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home),
        ),
      ),
    );
  // `-t<dir>`, `-o<file>`: a path glued to its option is read too.
  return [...words].some(
    (word) => reaches(word) || (word.startsWith("-") && reaches(word.replace(/^-+[a-zA-Z]*/, ""))),
  );
};

/**
 * The guarded dirs for `env`: its state and config dirs, the default config
 * dir and the OS account's, each built by core/workit-paths.mjs (`paths`).
 */
const guardedDirs = (env: NodeJS.ProcessEnv, paths: ReachPaths): ReachDirs => {
  let account: string | null = null;
  try {
    account = os.userInfo().homedir;
  } catch {
    // No account record: the env's dirs only.
  }
  return {
    state: paths.stateDir(env),
    configs: [
      paths.configDir(env),
      paths.configDir({}),
      ...(account ? [paths.configDir({ HOME: account, USERPROFILE: account })] : []),
    ],
    home: paths.userHome(env),
    env,
    fold: process.platform === "darwin" || process.platform === "win32",
  };
};
// write-reach:end

/** The guarded dirs for this process's env (core/workit-paths.mjs builds each). */
export const reachDirs = (env: NodeJS.ProcessEnv = process.env): ReachDirs =>
  guardedDirs(env, { configDir, stateDir, userHome });

/** Whether shell `text` run in `cwd` may write a guarded path (see the header). */
export const mayReach = (text: string, cwd: string): boolean =>
  mayReachWith(text, cwd, reachDirs());

/** Whether an edit of `file` reaches a guarded path. */
export const editReaches = (file: string, cwd: string): boolean =>
  fileReaches(file, cwd, reachDirs());

/** Fast launcher pre-check: could YouTrack be configured for this machine/workspace? */
export const hasYouTrackConfig = (env: NodeJS.ProcessEnv = process.env): boolean => {
  try {
    if (env.WORKIT_YOUTRACK_CONFIG && existsSync(env.WORKIT_YOUTRACK_CONFIG)) return true;
    let account: string | null = null;
    try {
      account = os.userInfo().homedir;
    } catch {
      // No account record: check env and default config dirs only.
    }
    const dirs = [
      configDir(env),
      configDir({}),
      ...(account ? [configDir({ HOME: account, USERPROFILE: account })] : []),
    ];
    for (const dir of new Set(dirs)) {
      if (existsSync(path.join(dir, "youtrack.json"))) return true;
      const ws = path.join(dir, "workspaces.json");
      if (existsSync(ws) && /"youtrack"/i.test(readFileSync(ws, "utf8"))) return true;
    }
    return false;
  } catch {
    return true;
  }
};

export { guardedForms, hasTaskStore, inStateStore, mayReachWith, STATE_STORES };
