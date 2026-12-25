// Before a verb posts: the text it was given holds no secret (docs/specs/threat-model.md).
// It reads what the command line names, so it needs no word of the verb itself.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import {
  allowSecrets,
  findSecrets,
  nameSecrets,
  passwordLines,
  REMOVE_SECRET,
} from "@workit-dev/core/src/forge/outgoing";
import { emit, fail, type Io } from "./output";
import { forgeDeps } from "./verbs/forge-common";
import { byPerson } from "./verbs/grant";

const ALLOW = "--allow-secret";
/** Flags whose value is a file that is sent, or `-` for stdin. */
const FILE_FLAGS = new Set([
  "--body-file",
  "--comment-file",
  "--exit-file",
  "--file",
  "-F",
  "--attach",
]);
const MAX_FILE = 4 * 1024 * 1024;

type Text = { from: string; text: string };

/** A file's text from the shell's directory, then `--cwd`; null for none, a binary or a huge one: the verb says why. */
const fileText = (io: Io, file: string): string | null => {
  const shell = io.env.PWD;
  for (const dir of [...(shell && path.isAbsolute(shell) ? [shell] : []), io.cwd])
    try {
      const full = path.resolve(dir, file);
      if (statSync(full).size > MAX_FILE) return null;
      const text = readFileSync(full, "utf8");
      return text.includes("\0") ? null : text;
    } catch {
      // The next directory, or the verb's own refusal.
    }
  return null;
};

const stdin = (): string | null => {
  try {
    return forgeDeps.readStdin();
  } catch {
    return null;
  }
};

/** What the command line says itself, and what the files and the stdin it names hold. */
function textsOf(verb: string, args: readonly string[], io: Io): Text[] {
  const out: Text[] = [];
  args.forEach((arg, at) => {
    const joined = /^(--[\w-]+)=([^]*)$/u.exec(arg);
    const flag = joined?.[1] ?? (args[at - 1]?.startsWith("-") ? args[at - 1] : null);
    const value = joined?.[2] ?? arg;
    out.push({ from: flag ?? "the text", text: value });
    const file =
      flag && FILE_FLAGS.has(flag)
        ? value
        : flag === "--entries" && /^(?:@|-$)/u.test(value)
          ? value.replace(/^@/u, "")
          : verb === "git" && /^-F./u.test(arg)
            ? arg.slice(2)
            : null;
    if (file === null) return;
    // `workit youtrack --file -` names a file.
    const text = file === "-" && verb !== "youtrack" ? stdin() : fileText(io, file);
    if (text !== null)
      out.push({ from: file === "-" ? `${flag} (stdin)` : `${flag} ${file}`, text });
  });
  return out;
}

/** The reason of `--allow-secret`, and the arguments without it. */
function allowance(args: readonly string[]): { why: string | null; rest: string[] } {
  const end = args.indexOf("--");
  const at = args.findIndex(
    (arg, index) => (end < 0 || index < end) && (arg === ALLOW || arg.startsWith(`${ALLOW}=`)),
  );
  if (at < 0) return { why: null, rest: [...args] };
  const joined = args[at] !== ALLOW;
  const why = joined ? args[at].slice(ALLOW.length + 1) : (args[at + 1] ?? "");
  return { why: why.trim(), rest: args.toSpliced(at, joined ? 1 : 2) };
}

/** The arguments for the verb, or the exit code of a refusal: nothing was sent then. */
export async function checkOutgoing(
  verb: string,
  args: readonly string[],
  io: Io,
): Promise<string[] | number> {
  const { why, rest } = allowance(args);
  allowSecrets(false);
  const actor = actorFromEnv(io.env);
  if (why !== null) {
    if (!why || why.startsWith("--"))
      return emit(io, fail("invalid_input", `${ALLOW} needs the reason: ${ALLOW} "<why>"`));
    if (!byPerson(io, actor))
      return emit(
        io,
        fail(
          "blocked",
          `secret_not_allowed: only the person passes ${ALLOW}, in their own terminal; nothing was sent`,
          { unblock: `run it without ${ALLOW}; if it is refused then, ${REMOVE_SECRET}` },
        ),
      );
  }
  const texts = textsOf(verb, rest, io);
  const found = texts
    .map(({ from, text }) => ({ from, secrets: findSecrets(text) }))
    .filter(({ secrets }) => secrets.length > 0);
  const named = found.map(({ from, secrets }) => `${from} ${nameSecrets(secrets)}`).join("; ");
  if (found.length && why === null)
    return emit(
      io,
      fail("blocked", `secret_in_text: nothing was sent; the text holds a secret: ${named}`, {
        data: { found },
        unblock: `${REMOVE_SECRET}, or write a stand-in such as <token>; if it must go out, only the user can send it, in their own terminal, with ${ALLOW} "<why>"`,
      }),
    );
  if (why !== null) {
    allowSecrets(true);
    if (found.length)
      appendObserved(io.cwd, {
        type: "secret.allowed",
        actor,
        verb,
        reason: why,
        found: found.flatMap(({ secrets }) => secrets),
      });
  }
  const spoken = texts.flatMap(({ from, text }) =>
    passwordLines(text).map((line) => `${from} line ${line}`),
  );
  if (spoken.length)
    io.stderr(
      `workit: warning: this may tell a password: ${spoken.slice(0, 3).join(", ")}${spoken.length > 3 ? ` and ${spoken.length - 3} more` : ""}\n`,
    );
  return rest;
}
