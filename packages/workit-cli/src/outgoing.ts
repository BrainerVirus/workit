// Before a verb posts: the text it was given holds no secret (docs/specs/threat-model.md).
// It reads what the command line names, so it needs no word of the verb itself.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import {
  allowSecrets,
  passwordLines,
  REMOVE_SECRET,
  secretRefusal,
  secretsIn,
} from "@workit-dev/core/src/forge/outgoing";
import { redactProse } from "@workit-dev/core/src/forge/redact";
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

type Text = { from: string; text: string; unread?: string };

const checkable = (text: string): string | { unread: string } =>
  text.length > MAX_FILE
    ? { unread: "is over 4 MB" }
    : text.includes("\0")
      ? { unread: "has a NUL byte" }
      : text;

/** A file's text from the shell's directory, then `--cwd`; null for none (the verb says so), `unread` for one nobody can check. */
const fileText = (io: Io, file: string): string | { unread: string } | null => {
  const shell = io.env.PWD;
  for (const dir of [...(shell && path.isAbsolute(shell) ? [shell] : []), io.cwd])
    try {
      const full = path.resolve(dir, file);
      if (statSync(full).size > MAX_FILE) return { unread: "is over 4 MB" };
      const text = readFileSync(full, "utf8");
      return checkable(text);
    } catch {
      // The next directory, or the verb's own refusal.
    }
  return null;
};

const stdin = (): string | { unread: string } | null => {
  try {
    return checkable(forgeDeps.readStdin());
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
    const from = file === "-" ? `${flag} (stdin)` : `${flag} ${file}`;
    if (typeof text === "string") out.push({ from, text });
    else if (text) out.push({ from, text: "", unread: text.unread });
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
  // A picture is attached as it is, and said so; a text that nobody can read is not sent.
  const unread = texts.filter((each) => each.unread);
  const isAttached = ({ from }: Text): boolean => from.startsWith("--attach");
  const attached = unread.filter(isAttached);
  const blind = unread.find((each) => !isAttached(each));
  if (blind && why === null)
    return emit(
      io,
      fail(
        "blocked",
        `text_unread: nothing was sent; ${blind.from} ${blind.unread}, so it cannot be read for secrets`,
        { unblock: "send plain text under 4 MB" },
      ),
    );
  for (const { from, unread: reason } of attached)
    io.stderr(`workit: warning: ${from} ${reason}: it was not read for secrets\n`);
  if (why !== null) {
    allowSecrets(true);
    appendObserved(io.cwd, {
      type: "secret.allowed",
      actor,
      verb,
      reason: redactProse(why),
      found: secretsIn(texts),
    });
  }
  const refusal = secretRefusal(texts);
  if (refusal)
    return emit(
      io,
      fail("blocked", refusal.error, { data: { found: refusal.found }, unblock: refusal.unblock }),
    );
  const spoken = texts.flatMap(({ from, text }) =>
    passwordLines(text).map((line) => `${from} line ${line}`),
  );
  if (spoken.length)
    io.stderr(
      `workit: warning: this may tell a password: ${spoken.slice(0, 3).join(", ")}${spoken.length > 3 ? ` and ${spoken.length - 3} more` : ""}\n`,
    );
  return rest;
}
