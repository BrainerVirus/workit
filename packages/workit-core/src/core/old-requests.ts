// The person's own words that `workit requests` of 5.0 kept, a folder per
// repository in `<state>/requests/`. Nothing writes them any more:
//   <item>.open      what was said of an open request, as JSON; only the person deletes it
//   <item>.closed    the same of a closed one, for 14 days
//   <message>.txt    a message, for 14 days, or for as long as an open request names it
//   store, <host>.unread
import fs from "node:fs";
import path from "node:path";

const KEEP_MS = 14 * 86_400_000;
const OPEN = ".open";

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** The messages that the open request in `file` names; null when that cannot be read. */
const messagesOf = (file: string): string[] | null => {
  try {
    const said = JSON.parse(fs.readFileSync(file, "utf8")) as { message: unknown }[];
    const messages = said.map(({ message }) => message);
    return messages.every((message) => typeof message === "string") ? messages : null;
  } catch {
    return null;
  }
};

const isOver = (file: string, now: number): boolean => {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat !== undefined && now - stat.mtimeMs > KEEP_MS;
};

const isWords = (name: string): boolean =>
  [OPEN, ".closed", ".txt"].some((ending) => name.endsWith(ending));

/** Each file of one repository's folder, and whether it is past its end. */
const filesIn = (dir: string, now: number): { file: string; over: boolean }[] => {
  const all = names(dir);
  const open = all.filter((name) => name.endsWith(OPEN));
  const needed = open.map((name) => messagesOf(path.join(dir, name)));
  const stays = (name: string): boolean =>
    name.endsWith(OPEN) ||
    (name.endsWith(".txt") &&
      needed.some((messages) => !messages || messages.includes(name.slice(0, -".txt".length)))) ||
    !isOver(path.join(dir, name), now);
  // `store` says whose words they are, so it goes with the last of them.
  const words = all.some((name) => isWords(name) && stays(name));
  return all.map((name) => ({
    file: path.join(dir, name),
    over: !(name === "store" && words) && !stays(name),
  }));
};

/** Hands each file under `state` to `end`, which removes it when it is past its end; then the folders that this emptied. */
export const endOldWords = (
  state: string,
  now: number,
  end: (file: string, over: boolean) => void,
): void => {
  const root = path.join(state, "requests");
  for (const name of names(root)) {
    const dir = path.join(root, name);
    const files = filesIn(dir, now);
    for (const { file, over } of files) end(file, over);
    if (!files.length || files.some(({ over }) => !over)) continue;
    try {
      // Only an empty one goes.
      fs.rmdirSync(dir);
      if (!names(root).length) fs.rmdirSync(root);
    } catch {
      // It stays.
    }
  }
};

/** The folder with the words, and how many requests are open in it. */
export const openWords = (state: string): { root: string; open: number } => {
  const root = path.join(state, "requests");
  const open = names(root).flatMap((name) =>
    names(path.join(root, name)).filter((file) => file.endsWith(OPEN)),
  );
  return { root, open: open.length };
};
