// Tells that an open item was recorded, closed or opened again in a repository, or that
// the person said that they leave or are back,
// by any process: the ledger's file is watched and only what was added to it is
// read. Nothing asks again and again, and at rest nothing runs.
import fs from "node:fs";
import path from "node:path";
import { ledgerPath } from "./ledger";

/** What one look reads at most; more than that counts as a change. */
const MOST = 1024 * 1024;
const NEEDS = /"type":"(?:needs|away)\./u;

const sizeOf = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

const addedIn = (file: string, from: number, to: number): string => {
  const block = Buffer.alloc(to - from);
  const fd = fs.openSync(file, "r");
  try {
    return block.toString("utf8", 0, fs.readSync(fd, block, 0, block.length, from));
  } finally {
    fs.closeSync(fd);
  }
};

/** Calls `onChange` after each change; null while there is no ledger, or no watching here. */
export const watchNeeds = (cwd: string, onChange: () => void): { close: () => void } | null => {
  try {
    const found = ledgerPath(cwd);
    if (!found.ok) return null;
    const file = found.value;
    let seen = sizeOf(file);
    const look = (): void => {
      const size = sizeOf(file);
      const from = seen;
      if (size === from) return;
      // A row may be written in the moment between two looks, but never in two parts.
      seen = size;
      // Shorter: it was tidied up.
      if (size < from || size - from > MOST || NEEDS.test(addedIn(file, from, size))) onChange();
    };
    const watcher = fs.watch(path.dirname(file), { persistent: false }, () => {
      try {
        look();
      } catch {
        // The next change is looked at again.
      }
    });
    watcher.on("error", () => watcher.close());
    return { close: () => watcher.close() };
  } catch {
    return null;
  }
};
