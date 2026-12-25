// The person's words that `requests` keeps (docs/specs/requests.md). The ledger
// has no erase, so it gets ids alone; the words are files for the user alone,
// in one place for all repositories: `<state>/requests/<repository>/`. There
//   <message>.txt    a message, for 14 days
//   <item>.open      the words of an open request, for as long as it is open; once
//                    config.json has no `requests` any more, 90 days without a change
//   <item>.closed    of a closed one, for 14 days more
//   <host>.unread    why the last session on a host is not read
//   store            the repository's store: when that is gone, so are the words
// A new file has an end from the start: `.open` comes last, once the row stands.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { requestsSaid } from "./core/config";
import { folderSlug, stateDir } from "./core/workit-paths.mjs";
import { resolveStore } from "./store/paths";

const KEEP_MS = 14 * 86_400_000;
const UNSET_MS = 90 * 86_400_000;
const [TEXT, OPEN, CLOSED, UNREAD] = [".txt", ".open", ".closed", ".unread"] as const;
const STORE = "store";

/** What one message said of a request. */
export type Said = {
  message: string;
  kind: "asked" | "again" | "changed" | "dropped";
  words: string;
  /** What of `words`, a sentence, the request is; files from before have none. */
  part?: string;
  /** What it is about, in the small model's words, never the person's. */
  title?: string;
};

type Env = NodeJS.ProcessEnv;
const rootOf = (env: Env): string => path.join(stateDir(env), "requests");

/** Where the words of the repository with the store `store` are. */
export const wordsAt = (store: string, env: Env = process.env): string =>
  path.join(rootOf(env), folderSlug(store));

/** The same for `cwd`; null where Workit keeps no store. */
export const wordsIn = (cwd: string, env?: Env): string | null => {
  const store = resolveStore(cwd);
  return store instanceof Error || !store.shared ? null : wordsAt(store.dir, env);
};

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const read = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const remove = (file: string): void => fs.rmSync(file, { recursive: true, force: true });
/** Removes a folder and what is in it, also where it is a link to one. */
const removeDir = (dir: string): void => {
  for (const name of names(dir)) remove(path.join(dir, name));
  remove(dir);
};
/** Its 14 days begin now, by the clock of the ledger's rows. */
const begin = (file: string): void => fs.utimesSync(file, new Date(), new Date());
const isOver = (file: string, after = KEEP_MS): boolean => {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return !stat || Date.now() - stat.mtimeMs > after;
};

const writeOwn = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Whole or not at all: another process may read it now. The state dir may be behind a symlink.
  const half = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(half, text, { mode: 0o600, flag: "wx" });
  fs.renameSync(half, file);
  begin(file);
};

/**
 * Removes, in every repository, what is past its end or whose repository is gone;
 * how many files that are, or with `dryRun` would be. Never throws.
 */
export const endOld = (env: Env = process.env, { dryRun = false } = {}): number => {
  let ended = 0;
  const unset = requestsSaid() === "unset";
  const end = (file: string, count = 1): void => {
    try {
      if (!dryRun) removeDir(file);
      ended += count;
    } catch {
      // The next one tries again.
    }
  };
  const root = rootOf(env);
  for (const each of names(root)) {
    const dir = path.join(root, each);
    const files = names(dir);
    const store = read(path.join(dir, STORE));
    // Without the name of its store, or with half of it, it is being made, or a crash left it.
    if (store && path.isAbsolute(store) ? !fs.existsSync(store) : isOver(dir))
      end(dir, files.length);
    else
      for (const name of files) {
        const file = path.join(dir, name);
        const open = name.endsWith(OPEN);
        if (name === STORE || name.endsWith(UNREAD) || (open && !unset)) continue;
        // Also what a crash left of a write.
        if (isOver(file, open ? UNSET_MS : KEEP_MS)) end(file);
      }
  }
  return ended;
};

/** Keeps the words of a message, for the repository with the store `store`. */
export const keepMessage = (store: string, message: string, text: string): void => {
  endOld();
  const dir = wordsAt(store);
  if (read(path.join(dir, STORE)) !== store) writeOwn(path.join(dir, STORE), store);
  writeOwn(path.join(dir, message + TEXT), text);
};

/** The words of a message; null once they are erased, or past their end. */
export const messageWords = (dir: string | null, message: string): string | null => {
  const file = dir && path.join(dir, path.basename(message) + TEXT);
  return file && !isOver(file) ? read(file) : null;
};

const itemFile = (dir: string, item: string, ending: string): string =>
  path.join(dir, path.basename(item) + ending);

/** What was said of a request, the first words first; empty once it is erased. */
export const requestWords = (dir: string | null, item: string): Said[] => {
  if (!dir) return [];
  const closed = itemFile(dir, item, CLOSED);
  const text = read(itemFile(dir, item, OPEN)) ?? (isOver(closed) ? null : read(closed));
  try {
    return text === null ? [] : (JSON.parse(text) as Said[]);
  } catch {
    return [];
  }
};

const writeWords = (dir: string, item: string, said: readonly Said[]): void => {
  const [open, closed] = [itemFile(dir, item, OPEN), itemFile(dir, item, CLOSED)];
  if (!said.length) return [open, closed].forEach(remove);
  // An open one stays open: its end is not for this to say.
  writeOwn(fs.existsSync(open) ? open : closed, JSON.stringify(said));
};

/** Adds what a message said of a request, before the ledger has the row. */
export const addWords = (dir: string, item: string, said: Said): void => {
  const before = requestWords(dir, item);
  // Read once more after a crash, the message that asked for it does not only repeat it.
  if (said.kind === "again" && before.some(({ message }) => message === said.message)) return;
  writeWords(dir, item, [...before.filter(({ message }) => message !== said.message), said]);
};

/** Closes and opens the files as the requests are: `open` has the items of the open ones. */
export const settleWords = (dir: string, open: ReadonlySet<string>): void => {
  for (const name of names(dir)) {
    const ending = [OPEN, CLOSED].find((each) => name.endsWith(each));
    if (!ending) continue;
    const item = name.slice(0, -ending.length);
    const wanted = open.has(item) ? OPEN : CLOSED;
    if (wanted === ending) continue;
    fs.renameSync(path.join(dir, name), itemFile(dir, item, wanted));
    if (wanted === CLOSED) begin(itemFile(dir, item, wanted));
  }
};

/** Erases a message, and what it said of each request. */
export const eraseMessage = (dir: string, message: string): void => {
  remove(path.join(dir, path.basename(message) + TEXT));
  for (const name of names(dir)) {
    const ending = [OPEN, CLOSED].find((each) => name.endsWith(each));
    if (!ending) continue;
    const item = name.slice(0, -ending.length);
    const said = requestWords(dir, item);
    const left = said.filter((each) => each.message !== message);
    if (left.length < said.length) writeWords(dir, item, left);
  }
};

/** Erases the words of one request, and the messages that they stood in. */
export const eraseRequest = (dir: string, item: string): void => {
  const messages = requestWords(dir, item).map(({ message }) => message);
  for (const message of messages) remove(path.join(dir, path.basename(message) + TEXT));
  writeWords(dir, item, []);
};

/** A repository's folder, by its name: only those are Workit's behind a link. */
const OWN = /-[0-9a-f]{12}$/u;
const wordFiles = (root: string): string[] =>
  names(root).flatMap((each) =>
    names(path.join(root, each)).filter((name) =>
      [TEXT, OPEN, CLOSED].some((ending) => name.endsWith(ending)),
    ),
  );

/** How many files with words there are, of every repository on this machine. */
export const wordsKept = (env: Env = process.env): number => wordFiles(rootOf(env)).length;

/**
 * Erases everything, of every repository on this machine; how many files with
 * words there were. Also where the folder is a link: then at its target, and the
 * link stays. Throws when something is left, or cannot be looked at.
 */
export const eraseAll = (env: Env = process.env): number => {
  const root = rootOf(env);
  const isLink = fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  if (isLink && !fs.existsSync(root))
    throw new Error(`not erased: ${root} is a link whose target cannot be reached`);
  const count = wordsKept(env);
  for (const each of names(root)) if (OWN.test(each)) removeDir(path.join(root, each));
  if (!isLink) remove(root);
  const left = wordsKept(env);
  if (left) throw new Error(`not erased: ${left} files with words are left in ${root}`);
  return count;
};

/** Why the sessions of `host` are not read, for `workit requests` and doctor; null: they are. */
export const setUnread = (store: string, host: string, why: string | null): void => {
  const file = path.join(wordsAt(store), host + UNREAD);
  if (why === null) remove(file);
  else if (read(file) !== why) writeOwn(file, why);
};

export const unreadHosts = (dir: string): { host: string; why: string }[] =>
  names(dir).flatMap((name) => {
    const why = name.endsWith(UNREAD) ? read(path.join(dir, name)) : null;
    return why === null ? [] : [{ host: name.slice(0, -UNREAD.length), why }];
  });
