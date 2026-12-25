// What Workit sends out (a PR, an issue, a comment, a release, a YouTrack note,
// a commit message) holds no secret. The text is refused, never masked: a text
// that changed on its way is a surprise. Two places ask: the CLI before a verb
// runs (workit-cli outgoing.ts), so nothing is sent at all, and the forge and
// YouTrack writes themselves, for text a verb builds.
// docs/specs/threat-model.md says what this stops and what it does not.
import { handsOverPassword, TOKEN_FORMS } from "./redact";

export type FoundSecret = { line: number; kind: string };

/** Written so that nobody takes it for one: "ghp_xxx", "<token>", "$TOKEN", "[REDACTED]", "…". */
const STANDS_IN =
  /[<>${}[\]…]|x{3}|\*{2}|\.{3}|example|fixture|placeholder|fake|dummy|sample|redacted|change-?me|your[-_ ]?|hunter2|s3cr3t/iu;
/** "a fake token ghp_…", "fixture: ghp_…". */
const NAMED_FALSE =
  /(?<!\p{L})(?:fake|dummy|fixture|placeholder|invented|made[- ]up)(?!\p{L})[^\n]{0,30}$/iu;
/** Neighbours of the alphabet or the digits, or one sign again and again. */
const runs = (value: string): boolean => {
  let run = 1;
  for (let at = 1; at < value.length; at += 1) {
    const step = value.charCodeAt(at) - value.charCodeAt(at - 1);
    run = step === 0 || step === 1 ? run + 1 : 1;
    if (run >= 8) return true;
  }
  return false;
};
const madeUp = (value: string, before: string): boolean =>
  STANDS_IN.test(value) || NAMED_FALSE.test(before) || runs(value) || new Set(value).size < 5;

const SECRET_NAME =
  "(?:token|secret|password|passwd|passphrase|passcode|pwd|contrase[nñ]a|senha|credentials?|(?:api|access|account|private|secret|signing|encryption)[_-]?key)";
/** `DB_PASSWORD=…`, `"apiKey": "…"`, `--client-secret …`, `?access_token=…`. */
const ASSIGNED = new RegExp(
  String.raw`(?<![\w.-])["'\x60]?(?:--)?[\w.-]{0,60}?${SECRET_NAME}["'\x60]?(?:[^\S\n]*[:=][^\S\n]*|(?<=--[\w-]{0,70})[^\S\n]+)(?:(?:bearer|basic|token)[^\S\n]+)?["'\x60]?([^\s"'\x60,;&|)]{8,})`,
  "giu",
);
const HEADER =
  /(?<![\w-])(?:authorization["']?[^\S\n]*[:=][^\S\n]*["']?(?:bearer|basic|token|digest)|bearer)[^\S\n]+([^\s"'`,;)]{12,})/giu;
/** `https://ana:word@host`, and `curl -u ana:word`. */
const URL_LOGIN =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/([^\s/:@"'`]{0,100}):([^\s/@"'`]{1,200})@/giu;
const CURL_LOGIN =
  /(?<!\S)curl(?!\S)[^\n]{0,300}?\s(?:-u|--user)[\s=]["']?[^\s"':]{1,100}:([^\s"']{4,200})/gu;
const WEBHOOK =
  /https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks)\/([^\s"'<>)`]{20,})/giu;
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\s|\\n)*(?:[A-Za-z-]+: [^\n]*\n\s*)*([A-Za-z0-9+/=]{16,})/gu;
/** What a page about logins writes for a password: "https://user:password@host". */
const LOGIN_WORD = /^(?:pass(?:word)?|pwd?|secret|token|x|y|word|p|b|test|[a-z])$/iu;

/** "deepseek-v4", "o200k_base", "2026-12-25": words, versions and dates joined by signs. */
const NAMELIKE =
  /^(?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?|\p{L}\d{1,4}\p{L}?)(?:[-_./:@+](?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?))*$/u;
/** Letters and digits together, or a sign no word has: a value and no word, path, call or digest. */
const looksReal = (value: string): boolean =>
  /\p{L}/u.test(value) &&
  (/\d/u.test(value) || /[!@#^]/u.test(value)) &&
  !NAMELIKE.test(value) &&
  !/^(?:sha\d+|md5)[:-]|[(\\]|:\/\/|^[~.]{0,2}\/|^(?:process|import|env|this|io|config)\./iu.test(
    value,
  );

type Rule = {
  kind: string;
  pattern: RegExp;
  /** Whether the match is a secret; `value` is its last group, or all of it. */
  counts?: (value: string) => boolean;
};
const RULES: readonly Rule[] = [
  ...TOKEN_FORMS.map(([kind, pattern]) => ({ kind, pattern })),
  { kind: "a private key", pattern: PRIVATE_KEY },
  { kind: "a webhook address", pattern: WEBHOOK },
  { kind: "a URL with a login", pattern: URL_LOGIN, counts: (value) => !LOGIN_WORD.test(value) },
  { kind: "a login for curl", pattern: CURL_LOGIN, counts: (value) => !LOGIN_WORD.test(value) },
  { kind: "a login header", pattern: HEADER, counts: looksReal },
  { kind: "a value given to a secret's name", pattern: ASSIGNED, counts: looksReal },
];

/** The secrets in `text`, one for each line, with the line and the kind and never the value. */
export function findSecrets(text: string): FoundSecret[] {
  const found = new Map<number, string>();
  for (const { kind, pattern, counts } of RULES)
    for (const match of text.matchAll(pattern)) {
      const value = match.at(-1) || match[0];
      const at = match.index + match[0].lastIndexOf(value);
      const before = text.slice(Math.max(0, at - 80), at);
      if (madeUp(value, before) || (counts && !counts(value))) continue;
      const line = lineAt(text, at);
      if (!found.has(line)) found.set(line, kind);
    }
  return [...found].map(([line, kind]) => ({ line, kind })).toSorted((a, b) => a.line - b.line);
}

const lineAt = (text: string, at: number): number => text.slice(0, at).split("\n").length;

/** The lines that may tell a password in plain words ("the password is …"): a warning, no refusal. */
export const passwordLines = (text: string): number[] =>
  text.split("\n").flatMap((line, at) => (handsOverPassword(line) ? [at + 1] : []));

/** "line 3 (a GitHub token), line 9 (a private key)". */
export const nameSecrets = (found: readonly FoundSecret[]): string =>
  found.map(({ line, kind }) => `line ${line} (${kind})`).join(", ");

export const REMOVE_SECRET =
  "take the secret out of the text (and replace it where it is used, if it was real)";

let allowed = false;
/** For one command: the person at their own terminal passed `--allow-secret`. */
export const allowSecrets = (yes: boolean): void => {
  allowed = yes;
};

/** Every text in a request: its arguments, and the strings of a JSON body. */
const textsIn = (args: readonly string[], input: string | undefined): string[] => {
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : value && typeof value === "object"
        ? Object.values(value).flatMap(strings)
        : [];
  if (input === undefined) return [...args];
  try {
    return [...args, ...strings(JSON.parse(input))];
  } catch {
    return [...args, input];
  }
};

/** Why a write must not be sent, or null: what the check before the verb could not see. */
export function writeRefusal(args: readonly string[], input?: string): string | null {
  if (allowed) return null;
  const found = textsIn(args, input).flatMap(findSecrets);
  return found.length
    ? `secret_in_text: nothing was sent; the text holds a secret: ${nameSecrets(found)}; ${REMOVE_SECRET}`
    : null;
}
