// What Workit sends out (a PR, an issue, a comment, a release, a YouTrack note,
// a commit message) holds no secret. The text is refused, never masked: a text
// that changed on its way is a surprise. Two places ask: the CLI before a verb
// runs (workit-cli outgoing.ts), so nothing is sent at all, and the forge and
// YouTrack writes themselves, for text a verb builds.
// docs/specs/threat-model.md says what this stops and what it does not.
import { handsOverPassword, TOKEN_FORMS } from "./redact";

export type FoundSecret = { line: number; kind: string };

/** A whole name in place of a value: "$TOKEN", "${TOKEN}", "$(cat file)", "<token>", "[REDACTED]", "%TOKEN%". */
const NAME_ONLY =
  /^(?:\$\w+|\$\{\{?[^{}]*\}{0,2}|\$\(.*|<[^<>]*>?|\[[^[\]]*\](?:[{+*].*)?|\(?\[(?:\^|\w-\w).*|\{\{?[\w. -]*\}{0,2}|%\w+%)[.:]?$/u;
/** Written so that nobody takes it for a secret: "ghp_xxx", "abc…", "changeme". */
const STANDS_IN =
  /…|x{3}|\*{2}|\.{3}|example|fixture|placeholder|fake|dummy|sample|redacted|change-?me|your[-_ ]?|hunter2|s3cr3t|abc123|(?:my|super|top)[-_]?(?:secret|password|token|key)|^p[a@]ss?w[o0]rd\d{0,3}!?$/iu;
/** The token that jwt.io shows, by its middle: sub 1234567890, John Doe. */
const JWT_SHOWN = "eyJzdWIiOiIxMjM0NTY3ODkw";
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
  NAME_ONLY.test(value) ||
  STANDS_IN.test(value) ||
  value.includes(JWT_SHOWN) ||
  NAMED_FALSE.test(before) ||
  runs(value) ||
  new Set(value).size < 5;

const SECRET_NAME =
  "(?:token|secret|password|passwd|passphrase|passcode|pwd|contrase[nñ]a|senha|credentials?|(?:api|access|account|private|secret|signing|encryption)[_-]?key)";
/** `DB_PASSWORD=…`, `"apiKey": "…"`, `--client-secret …`, `?access_token=…`, `| DB_PASSWORD | … |`. */
const ASSIGNED = new RegExp(
  String.raw`(?<![\w.-])["'\x60]?(?:--)?[\w.-]{0,60}?${SECRET_NAME}["'\x60]?(?:[^\S\n]*[:=|][^\S\n]*|(?<=--[\w-]{0,70})[^\S\n]+)(?:(?:bearer|basic|token)[^\S\n]+)?["'\x60]?([^\s"'\x60,;&|)]{8,})`,
  "giu",
);
const HEADER =
  /(?<![\w-])(?:authorization["']?[^\S\n]*[:=][^\S\n]*["']?(?:bearer|basic|token|digest)|bearer)[^\S\n]+([^\s"'`,;)]{12,})/giu;
/** `https://ana:word@host`, and `curl -u ana:word`. */
const URL_LOGIN =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/(?<user>[^\s/:@"'`]{0,100}):(?<value>[^\s/@"'`]{1,200})@(?<host>[^\s/:"'`),]{0,200})/giu;
const CURL_LOGIN =
  /(?<!\S)curl(?!\S)[^\n]{0,300}?\s(?:-u|--user)[\s=]["']?[^\s"':]{1,100}:([^\s"']{4,200})/gu;
const WEBHOOK =
  /https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks)\/([^\s"'<>)`]{20,})/giu;
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\s|\\n)*(?:[A-Za-z-]+: [^\n]*\n\s*)*([A-Za-z0-9+/=]{16,})/gu;
/** What a page about logins writes for a password: "https://user:password@host". */
const LOGIN_WORD = /^(?:pass(?:word|wd)?|pwd?|secret|token|word|test|[a-z])$/iu;
/** A machine of one's own, a service of a compose file, or a name kept for examples (RFC 2606, RFC 6761). */
const EXAMPLE_HOST =
  /^(?:|local(?:host)?|127\.[\d.]+|0\.0\.0\.0|\[?::1\]?|[a-z][a-z_-]*|(?:.*\.)?(?:example|test|invalid|localhost|local)(?:\.(?:com|org|net))?)$/iu;
const realLogin = (value: string, { host = "" }: Groups): boolean =>
  !LOGIN_WORD.test(value) && !(EXAMPLE_HOST.test(host) && !looksReal(value));

/** "deepseek-v4", "o200k_base", "2026-12-25": words, versions and dates joined by signs. */
const NAMELIKE =
  /^(?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?|\p{L}\d{1,4}\p{L}?)(?:[-_./:@+](?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?))*$/u;
/** "getToken2(…", "/run/a1", "sha256-…", "env.TOKEN_2": code, a path or a digest. */
const CODE =
  /^[\w.$]*\p{L}{4}\d?\(|\\|:\/\/|^[~.]{0,2}\/|^(?:sha\d+|md5)[:-]|^(?:process|import|env|this|io|config)\./iu;
/** Letters and digits together, or a sign no word has: a value and no word. */
const looksReal = (value: string): boolean =>
  /\p{L}/u.test(value) &&
  (/\d/u.test(value) || /[!@#^$]/u.test(value)) &&
  !NAMELIKE.test(value) &&
  !CODE.test(value);
/** "sk-button-primary-hover-2": a name in a style sheet, all small words. */
const isKeyName = (value: string): boolean => /^sk(?:-(?:[a-z]+|\d{1,3}))+$/u.test(value);

type Groups = Readonly<Record<string, string>>;
type Rule = {
  kind: string;
  pattern: RegExp;
  /** Whether the match is a secret; `value` is its group of that name, its last one, or all of it. */
  counts?: (value: string, groups: Groups) => boolean;
};
const RULES: readonly Rule[] = [
  ...TOKEN_FORMS.map(([kind, pattern]) => ({
    kind,
    pattern,
    counts: (value: string) => !isKeyName(value),
  })),
  { kind: "a private key", pattern: PRIVATE_KEY },
  { kind: "a webhook address", pattern: WEBHOOK },
  { kind: "a URL with a login", pattern: URL_LOGIN, counts: realLogin },
  { kind: "a login for curl", pattern: CURL_LOGIN, counts: looksReal },
  { kind: "a login header", pattern: HEADER, counts: looksReal },
  { kind: "a value given to a secret's name", pattern: ASSIGNED, counts: looksReal },
];

/** The secrets in `text`, one for each line, with the line and the kind and never the value. */
export function findSecrets(text: string): FoundSecret[] {
  const found = new Map<number, string>();
  for (const { kind, pattern, counts } of RULES) {
    // Matches come in order: each line is counted from the one before, so a long text is read once.
    let [line, counted] = [1, 0];
    for (const match of text.matchAll(pattern)) {
      const groups: Groups = match.groups ?? {};
      const value = groups.value ?? (match.at(-1) || match[0]);
      const at = match.index + match[0].lastIndexOf(value);
      const before = text.slice(Math.max(0, at - 80), at);
      if (madeUp(value, before) || (counts && !counts(value, groups))) continue;
      for (; counted < at; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
      if (!found.has(line)) found.set(line, kind);
    }
  }
  return [...found].map(([line, kind]) => ({ line, kind })).toSorted((a, b) => a.line - b.line);
}

/** The lines that may tell a password in plain words ("the password is …"): a warning, no refusal. */
export const passwordLines = (text: string): number[] =>
  text.split("\n").flatMap((line, at) => (handsOverPassword(line) ? [at + 1] : []));

/** "line 3 (a GitHub token), line 9 (a private key)". */
export const nameSecrets = (found: readonly FoundSecret[]): string =>
  found.map(({ line, kind }) => `line ${line} (${kind})`).join(", ");

export const REMOVE_SECRET =
  "take the secret out of the text (and replace it where it is used, if it was real)";
const WAY_OUT = `${REMOVE_SECRET}, or write a stand-in such as <token>; if it must go out, only the user can send it, in their own terminal, with --allow-secret "<why>"`;

export type SecretRefusal = { error: string; unblock: string; found: FoundIn[] };
export type FoundIn = { from: string; secrets: FoundSecret[] };

let allowed = false;
/** For one command: the person at their own terminal passed `--allow-secret`. */
export const allowSecrets = (yes: boolean): void => {
  allowed = yes;
};

export const secretsIn = (texts: readonly { from: string; text: string }[]): FoundIn[] =>
  texts
    .map(({ from, text }) => ({ from, secrets: findSecrets(text) }))
    .filter(({ secrets }) => secrets.length > 0);

/** The one refusal of a text with a secret, whoever finds it; null when there is none, or it is allowed. */
export function secretRefusal(
  texts: readonly { from: string; text: string }[],
  unblock: string = WAY_OUT,
): SecretRefusal | null {
  if (allowed) return null;
  const found = secretsIn(texts);
  if (found.length === 0) return null;
  const named = found.map(({ from, secrets }) => `${from} ${nameSecrets(secrets)}`).join("; ");
  return {
    error: `secret_in_text: nothing was sent; the text holds a secret: ${named}`,
    unblock,
    found,
  };
}

/** A commit or a tag that a push sends. */
export type SentMessage = { ref: string; text: string };

/** A push with a secret in a message. The messages of commits are the only words of a push that are read. */
export const messageRefusal = (messages: readonly SentMessage[]): SecretRefusal | null =>
  secretRefusal(
    messages.map(({ ref, text }) => ({ from: `the message of ${ref}`, text })),
    'take the secret out of the message: the last commit with workit git commit --amend -m "<msg>", an older one of your own that is not pushed with git rebase -i (an agent asks the user first), a tag by making it again; replace the secret where it is used, if it was real. If it must go out, only the user can send it, in their own terminal, with --allow-secret "<why>"',
  );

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
export const writeRefusal = (args: readonly string[], input?: string): SecretRefusal | null =>
  secretRefusal(textsIn(args, input).map((text) => ({ from: "the text", text })));
