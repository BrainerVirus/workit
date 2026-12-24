// The person's messages that `requests` reads, beside the ledger and not in it:
// the ledger has no erase. One file for each message, for the user alone:
// `<store>/requests/<message>.txt`. They end after 14 days, when `requests` is
// off, and with `workit requests --forget`. `<host>.unread` beside them says why
// the sessions of a host are not read.
import fs from "node:fs";
import path from "node:path";
import { resolveStore } from "./store/paths";

export const KEEP_DAYS = 14;
const KEEP_MS = KEEP_DAYS * 86_400_000;
const TEXT = ".txt";
const UNREAD = ".unread";

const dirOf = (store: string): string => path.join(store, "requests");
/** The store of `cwd`; null where Workit keeps none. */
export const requestStore = (cwd: string): string | null => {
  const store = resolveStore(cwd);
  return store instanceof Error || !store.shared ? null : store.dir;
};

const named = (store: string, ending: string): string[] => {
  try {
    return fs.readdirSync(dirOf(store)).filter((name) => name.endsWith(ending));
  } catch {
    return [];
  }
};

const writeOwn = (store: string, name: string, text: string): void => {
  fs.mkdirSync(dirOf(store), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dirOf(store), name), text, { mode: 0o600 });
};

/** Removes what is older than 14 days. */
const endOld = (store: string): void => {
  for (const name of named(store, TEXT)) {
    const file = path.join(dirOf(store), name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > KEEP_MS) fs.rmSync(file, { force: true });
  }
};

export const keepText = (store: string, message: string, text: string): void => {
  endOld(store);
  writeOwn(store, `${message}${TEXT}`, text);
  // The clock of the rows, so that both end by the same one.
  const now = new Date();
  fs.utimesSync(path.join(dirOf(store), `${message}${TEXT}`), now, now);
};

/** The words of a message; null once they are erased, or past their end. */
export const textOf = (store: string | null, message: string): string | null => {
  if (!store || !/^[0-9a-f]+$/u.test(message)) return null;
  const file = path.join(dirOf(store), `${message}${TEXT}`);
  try {
    return Date.now() - fs.statSync(file).mtimeMs > KEEP_MS ? null : fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export const eraseText = (store: string, message: string): void =>
  fs.rmSync(path.join(dirOf(store), `${message}${TEXT}`), { force: true });

/** Removes every message and note at once; how many messages there were. */
export const eraseTexts = (store: string): number => {
  const { length } = named(store, TEXT);
  fs.rmSync(dirOf(store), { recursive: true, force: true });
  return length;
};

/** Why the sessions of `host` are not read, for `workit requests` and doctor; null: they are. */
export const setUnread = (store: string, host: string, why: string | null): void => {
  const name = `${host}${UNREAD}`;
  if (why !== null) writeOwn(store, name, why);
  else fs.rmSync(path.join(dirOf(store), name), { force: true });
};

export const unreadHosts = (store: string): { host: string; why: string }[] =>
  named(store, UNREAD).flatMap((name) => {
    try {
      const why = fs.readFileSync(path.join(dirOf(store), name), "utf8");
      return [{ host: name.slice(0, -UNREAD.length), why }];
    } catch {
      return [];
    }
  });
