// A throwaway folder for one step of an upgrade. It goes when the step ends,
// and when Ctrl-C or a SIGTERM ends the process: the handler removes it and
// then lets the signal do what it would have done.
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "../admin/guarded-fs";

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

const open = (prefix: string): { dir: string; close: () => void; release: () => void } => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const close = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  const release = () => {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    release();
    try {
      close();
    } finally {
      process.kill(process.pid, signal);
    }
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  return { dir, close, release };
};

/** Run `fn` with its own temp folder. */
export const withScratch = async <T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> => {
  const scratch = open(prefix);
  try {
    return await fn(scratch.dir);
  } finally {
    scratch.close();
    // A signal that came while a spawnSync held this thread is delivered on
    // the next turn of the event loop: it still ends the process.
    await new Promise((resolve) => setImmediate(resolve));
    scratch.release();
  }
};

/** The same around synchronous work. */
export const withScratchSync = <T>(prefix: string, fn: (dir: string) => T): T => {
  const scratch = open(prefix);
  try {
    return fn(scratch.dir);
  } finally {
    scratch.close();
    setImmediate(scratch.release);
  }
};
