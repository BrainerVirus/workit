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

/**
 * `text` with each variable a shell replaces (`$X`, `${X}`, `${X:-default}`, PowerShell's
 * `$env:X`) given its `value`, else its default; one with neither stays as written.
 */
const expandPath = (text: string, value: (name: string) => string | undefined): string => {
  const variable = /\$(?:(?:env:)?([a-z_]\w*)|\{(?:env:)?([a-z_]\w*)(?:\}|(:?[-=])))/giy;
  let out = "";
  for (let at = 0; at < text.length;) {
    const next = text.indexOf("$", at);
    if (next < 0) return out + text.slice(at);
    out += text.slice(at, next);
    variable.lastIndex = next;
    const found = variable.exec(text);
    let end = found ? variable.lastIndex : next + 1;
    let known = found ? value(found[1] ?? found[2] ?? "") : undefined;
    if (found?.[3]) {
      const from = end;
      for (let depth = 1; end < text.length && depth > 0; end++)
        depth += text[end] === "{" ? 1 : text[end] === "}" ? -1 : 0;
      known ??= expandPath(text.slice(from, end - 1), value);
    }
    out += known ?? text.slice(next, end);
    at = end;
  }
  return out;
};

/** A variable's value in the hook's environment, as the command it judges will see it. */
const valueIn = (dirs: ReachDirs) => (name: string) =>
  name === "PWD"
    ? "."
    : name === "OLDPWD"
      ? undefined
      : dirs.env[name] || (name === "HOME" ? dirs.home : undefined);

/** `file` with a leading `~` as the home. */
const fromTilde = (file: string, home: string) => file.replace(/^~(?=[\\/]|$)/, () => home);

/** Whether a path step holds a character the shell matches names with. */
const PATTERN = /[*?[]/;
/** Whether `step`, a name or a pattern, stands for `name`; as in a shell, no pattern finds a leading dot. */
const standsFor = (step: string, name: string): boolean => {
  if (!PATTERN.test(step)) return step === name;
  if (name.startsWith(".") && !step.startsWith(".")) return false;
  const rule = step.replace(
    /\[([!^]?)(\]?[^\]]*)\]|[\\^$.+(){}|[\]*?]/g,
    (char: string, not?: string, set?: string) =>
      set !== undefined
        ? `[${not ? "^" : ""}${set.replace(/[\\[\]^]/g, "\\$&")}]`
        : char === "*"
          ? ".*"
          : char === "?"
            ? "."
            : `\\${char}`,
  );
  try {
    return new RegExp(`^${rule}$`, "s").test(name);
  } catch {
    return false;
  }
};

/** A test of one step on the way to a guarded path. */
type StepTest = (step: string) => boolean;
const named =
  (name: string): StepTest =>
  (step) =>
    standsFor(step, name);
/** One step of a STATE_STORES path: a pattern is held against names Workit gives. */
const storeStep = (want: string): StepTest => {
  const whole = new RegExp(
    `^${want.replaceAll(".", "\\.").replaceAll("*", ".*").replaceAll("#", "\\d+")}$`,
  );
  const names = ["", "-tokens"].map((rest) => want.replaceAll("*", rest).replaceAll("#", "1"));
  return (step) =>
    want === "*" || (PATTERN.test(step) ? names.some((n) => standsFor(step, n)) : whole.test(step));
};
/** What is guarded below a state dir, a config dir and a `.git`, by the name a refusal goes by. */
const STATE_PATHS = STATE_STORES.map((store) => ({
  name: store,
  way: store.split("/").map(storeStep),
}));
const CONFIG_PATHS = ["workspaces.json", "workspaces.json.seal"].map((file) => ({
  name: "config",
  way: [named(file)],
}));
const GIT_PATHS = ["ledger", "store.db", "store.db-wal", "store.db-shm", "store.db-journal"].map(
  (file) => ({ name: "ledger", way: [named("workit"), named(file)] }),
);

/** Where `steps` lead: to the guarded path `way` or into it ("in"), to a folder that holds it ("over"), or past it. */
const meets = (steps: readonly string[], way: readonly StepTest[]): "in" | "over" | null => {
  if (way.length === 0) return "in";
  if (steps.length === 0) return "over";
  if (steps[0] === "**") {
    const deeper = meets(steps, way.slice(1));
    return deeper === "in" ? deeper : meets(steps.slice(1), way);
  }
  return way[0](steps[0]) ? meets(steps.slice(1), way.slice(1)) : null;
};
const stepsOf = (file: string) => file.split(/[\\/]+/).filter((step) => step && step !== ".");

/**
 * The guarded path that `text` names after a variable without a known value: only the
 * tail tells, so it counts when it is a store's or a config file's own (`…/workit/<it>`).
 */
const unknownReach = (text: string): string | null => {
  const found = /\$(?:\{(?:env:)?(\w+)[^{}]*\}|(?:env:)?(\w+))([\\/][^$`]*)$/i.exec(text);
  if (!found) return null;
  const steps = stepsOf(found[3]);
  const own = /^WORKIT_(?:STATE_DIR|CONFIG(?:_DIR)?)$/.test(found[1] ?? found[2] ?? "");
  for (let at = own ? -1 : 0; at < steps.length; at++) {
    const below = steps.slice(at + 1);
    if ((at >= 0 && steps[at] !== "workit") || /^[*?]*$/.test(below[0] ?? "")) continue;
    const guarded = [
      ...STATE_PATHS,
      ...CONFIG_PATHS,
      ...(steps[at - 1] === ".git" ? GIT_PATHS.map((p) => ({ ...p, way: p.way.slice(1) })) : []),
    ].find(({ way }) => meets(below, way) === "in");
    if (guarded) return guarded.name;
  }
  return null;
};

/**
 * The guarded dirs' tests: `canon` a file's real path, `at` a guarded path or below it,
 * `covers` the guarded path a pattern can stand for or, with `takes` (a delete or a move
 * of a folder), one that goes with it.
 */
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
  const covers = (file: string, takes: boolean): string | null => {
    const top = path.parse(file).root;
    const steps = file.slice(top.length).split(path.sep === "/" ? /\/+/ : /[\\/]+/);
    const first = steps.findIndex((step) => PATTERN.test(step));
    if (first < 0 && !takes) return null;
    const plain = first < 0 ? file : top + steps.slice(0, first).join(path.sep);
    const all = [...stepsOf(canon(plain)), ...(first < 0 ? [] : steps.slice(first).map(fold))];
    const below = (dir: string, paths: typeof STATE_PATHS) => {
      const lead = stepsOf(dir).map(named);
      return paths.find(({ way }) => {
        const how = meets(all, [...lead, ...way]);
        return how === "in" || (takes && how === "over");
      })?.name;
    };
    const git = first < 0 ? -1 : all.lastIndexOf(".git");
    return (
      below(state, STATE_PATHS) ??
      configs.map((dir) => below(dir, CONFIG_PATHS)).find(Boolean) ??
      (git >= 0 && GIT_PATHS.some(({ way }) => meets(all.slice(git + 1), way) === "in")
        ? "ledger"
        : null)
    );
  };
  return { canon, at, covers };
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
  const { canon, at, covers } = reachTests(dirs);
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
  // A value the split below would cut is left to the runtime too.
  let cut = false;
  const known = valueIn(dirs);
  const expanded = expandPath(bare, (name) => {
    const value = known(name);
    cut ||= value !== undefined && BREAKS.test(value);
    return value;
  });
  if (cut) return true;
  const takes = /\b(?:rm|mv|del|remove-item|move-item)\b/i.test(bare);
  const words = new Set(expanded.split(/[\s;&|()<>=:,]+/).filter(Boolean));
  if (words.size > 64) return true;
  const home = dirs.env.HOME || dirs.home;
  const reaches = (word: string) => {
    if (climbs(word) || unknownReach(word)) return true;
    const file = path.resolve(cwd, fromTilde(word, home));
    return at(canon(file)) || covers(file, takes) !== null;
  };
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

export {
  expandPath,
  fromTilde,
  guardedForms,
  hasTaskStore,
  inStateStore,
  mayReachWith,
  reachTests,
  STATE_STORES,
  unknownReach,
  valueIn,
};
