// Stand-ins for the programs that open a window (fixtures/person-window): no
// test opens a real one.
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "@/packages/workit-core/src/core/person-command";

const SCRIPT = path.join(import.meta.dir, "../fixtures/person-window/stand-in.sh");

/** What the program prints and how it ends; `sleep`: seconds that it stays open first. */
export type Says = { stdout?: string; stderr?: string; status?: number; sleep?: number };
/** As zenity ends when that button is pressed. */
export const ALLOW: Says = { stdout: "Allow\n", status: 1 };
export const DENY: Says = { stdout: "Don't allow\n", status: 1 };

/** Puts a stand-in at `program` that answers `says` and writes what it was asked to `asked`. */
export const standIn = (program: string, asked: string, says: Says): string => {
  if (!fs.existsSync(program)) fs.copyFileSync(SCRIPT, program);
  const lines = Object.entries({ asked, ...says }).map(
    ([name, value]) => `${name}=${shellQuote(String(value))}`,
  );
  fs.writeFileSync(`${program}.says`, `${lines.join("\n")}\n`);
  return program;
};
