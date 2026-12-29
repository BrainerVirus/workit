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
const PASSWORD_LABEL = /(?:password|passwd|passphrase|passcode|pwd|contrase[nñ]a|senha)/iu;
/** Encoding, hash and protocol names that combine letters and digits but are not passwords. */
const TECH_WORD =
  /^(?:sha\d+|md5|base64(?:url)?|utf\d+(?:le|be)?|argon2i?d?|pbkdf2|oauth2|ed25519|x25519|pkcs\d+|aes\d+|rsa\d+|tls1\d*|http2|http3|ipv[46])$/iu;
/** `DB_PASSWORD=…`, `"apiKey": "…"`, `--client-secret …`, `?access_token=…`, `| DB_PASSWORD | … |`. */
const ASSIGNED = new RegExp(
  String.raw`(?<![\w.-])["'\x60]?(?<label>(?:--)?[\w.-]{0,60}?${SECRET_NAME})["'\x60]?(?:[^\S\n]*[:=|][^\S\n]*|(?<=--[\w-]{0,70})[^\S\n]+)(?:(?:bearer|basic|token)[^\S\n]+)?["'\x60]?(?<value>[^\s"'\x60,;&|)]{6,})`,
  "giu",
);
const HEADER =
  /(?<![\w-])(?:authorization["']?[^\S\n]*[:=][^\S\n]*["']?(?:bearer|basic|token|digest)|bearer)[^\S\n]+([^\s"'`,;)]{12,})/giu;
/** `https://ana:word@host`, and `curl -u ana:word`. */
const URL_LOGIN =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/(?<user>[^\s/:@"'`]{0,100}):(?<value>[^\s/@"'`]{1,200})@(?<host>[^\s/:"'`),]{0,200})/giu;
const CURL_LOGIN =
  /(?<![\w-])curl(?![\w-])[^\n]{0,300}?\s(?:-u|--user)[\s=]["']?[^\s"':]{1,100}:(?<value>[^\s"'`)]{4,200})/gu;
const URL_IN_LINE =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/(?:[^\s/@"'`]{0,200}@)?(\[[^\]]+\]|[^\s/:"'`)\]]{1,200})/giu;
/** `sshpass -p word`, `sshpass -pword`, `sshpass -p "word"`. */
const SSHPASS_LOGIN =
  /(?<![\w-])sshpass(?![\w-])[^\n]{0,200}?\s-p[^\S\n]*(?:(["'])(?<quoted>[^"'\n]{4,200})\1|(?<value>[^\s"'`)]{4,200}))/gu;
/** `mysql -pword`, `mysqldump --password=word` (never `mysql -p db`, where `-p` prompts). */
const MYSQL_LOGIN =
  /(?<![\w-])mysql(?:dump|admin|import|show)?(?![\w-])[^\n]{0,200}?\s(?:-p(?!\s|$)|--password=)(?:(["'])(?<quoted>[^"'\n]{4,200})\1|(?<value>[^\s"'`)]{4,200}))/gu;
const MYSQL_HOST = /\s(?:-h[^\S\n]*|--host=)([^\s"'`]+)/u;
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
const realCurlLogin = (value: string, _groups: Groups, lineText: string): boolean => {
  if (LOGIN_WORD.test(value)) return false;
  if (looksReal(value)) return true;
  const hosts = [...lineText.matchAll(URL_IN_LINE)].map((match) => match[1] ?? "");
  return hosts.length === 0 || hosts.some((host) => !EXAMPLE_HOST.test(host));
};
const realMysqlLogin = (value: string, _groups: Groups, lineText: string): boolean => {
  if (LOGIN_WORD.test(value)) return false;
  if (looksReal(value)) return true;
  const host = MYSQL_HOST.exec(lineText)?.[1] ?? "";
  return !host || !EXAMPLE_HOST.test(host);
};

/** "deepseek-v4", "o200k_base", "2026-12-25": words, versions and dates joined by signs. */
const NAMELIKE =
  /^(?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?|\p{L}\d{1,4}\p{L}?)(?:[-_./:@+](?:\p{L}+\d{0,5}|v?\d{1,4}\p{L}?))*$/u;
/** "getToken2(…", "/run/a1", "sha256-…", "env.TOKEN_2": code, a path or a digest. */
const CODE =
  /^[\w.$]*\p{L}{4}\d?\(|\\|:\/\/|^[~.]{0,2}\/|^(?:sha\d+|md5)[:-]|^(?:process|import|env|this|io|config)\./iu;
const TYPE_IDENT = String.raw`\p{L}+\d{0,5}(?:[_.](?:\p{L}+\d{0,5}))*`;
/** `Optional[str2]`, `Token2<string>`, `List[Optional[str2]]`: type annotations, never secrets. */
const TYPE_NAME = new RegExp(
  String.raw`^${TYPE_IDENT}(?:\[${TYPE_IDENT}(?:\[${TYPE_IDENT}\])?\]|<${TYPE_IDENT}(?:<${TYPE_IDENT}>)?>)(?:\[\])?[?;]?$`,
  "u",
);
/** Letters and digits together, or a sign no word has: a value and no word. */
const looksReal = (value: string): boolean =>
  /\p{L}/u.test(value) &&
  (/\d/u.test(value) || /[!@#^$]/u.test(value)) &&
  !NAMELIKE.test(value) &&
  !CODE.test(value) &&
  !TYPE_NAME.test(value);
const looksAssignedSecret = (value: string, { label = "" }: Groups): boolean => {
  if (CODE.test(value) || TYPE_NAME.test(value) || TECH_WORD.test(value)) return false;
  if (value.length >= 8 && looksReal(value)) return true;
  return (
    PASSWORD_LABEL.test(label) &&
    /\p{L}{2}/u.test(value) &&
    /\d/u.test(value) &&
    !/\//u.test(value) &&
    !/^test[-_]/iu.test(value)
  );
};
/** "sk-button-primary-hover-2": a name in a style sheet, all small words. */
const isKeyName = (value: string): boolean => /^sk(?:-(?:[a-z]+|\d{1,3}))+$/u.test(value);

type Groups = Readonly<Record<string, string>>;
type Rule = {
  kind: string;
  pattern: RegExp;
  /** Whether the match is a secret; `value` is its group of that name, its last one, or all of it. */
  counts?: (value: string, groups: Groups, lineText: string) => boolean;
};
const PROVIDER_RULE_SLUGS: Readonly<Record<string, string>> = {
  "a GitHub token": "github-token",
  "a GitLab token": "gitlab-token",
  "a GitLab session": "gitlab-session",
  "an npm token": "npm-token",
  "a YouTrack token": "youtrack-token",
  "a SonarQube token": "sonarqube-token",
  "a Hugging Face token": "huggingface-token",
  "a PyPI token": "pypi-token",
  "a DigitalOcean token": "digitalocean-token",
  "a SendGrid key": "sendgrid-key",
  "a Slack token": "slack-token",
  "an AWS key": "aws-key",
  "an API key (sk-)": "api-key-sk",
  "a Stripe key": "stripe-key",
  "a Google API key": "google-api-key",
  "a Google OAuth token": "google-oauth-token",
  "a Google OAuth secret": "google-oauth-secret",
  "a Shopify token": "shopify-token",
  "a JSON web token": "jwt",
  "a private key": "private-key",
  "a webhook address": "webhook-url",
};

const ruleSlug = (kind: string): string =>
  PROVIDER_RULE_SLUGS[kind] ??
  kind
    .toLowerCase()
    .replace(/^an?\s+/u, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");

const PROVIDER_RULES: readonly (Rule & { rule: string })[] = [
  ...TOKEN_FORMS.map(([kind, pattern]) => ({
    rule: ruleSlug(kind),
    kind,
    pattern,
    counts: (value: string) => !isKeyName(value),
  })),
  { rule: "private-key", kind: "a private key", pattern: PRIVATE_KEY },
  { rule: "webhook-url", kind: "a webhook address", pattern: WEBHOOK },
];

const RULES: readonly Rule[] = [
  ...PROVIDER_RULES,
  { kind: "a URL with a login", pattern: URL_LOGIN, counts: realLogin },
  { kind: "a login for curl", pattern: CURL_LOGIN, counts: realCurlLogin },
  {
    kind: "a password for sshpass",
    pattern: SSHPASS_LOGIN,
    counts: (value) => !LOGIN_WORD.test(value),
  },
  { kind: "a password for mysql", pattern: MYSQL_LOGIN, counts: realMysqlLogin },
  { kind: "a login header", pattern: HEADER, counts: looksReal },
  { kind: "a value given to a secret's name", pattern: ASSIGNED, counts: looksAssignedSecret },
];

const lineAt = (text: string, at: number): string => {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  return text.slice(start, end < 0 ? text.length : end);
};

type ProviderSecretHit = {
  /** 1-based line where the secret match starts. */
  line: number;
  /** 1-based line where the secret match ends (differs from `line` for multi-line keys). */
  endLine: number;
  /** Stable rule slug used in allowlist fingerprints. */
  rule: string;
  /** Human-readable secret kind (never the value). */
  kind: string;
};

/**
 * High-signal provider-format secrets in `text` (provider tokens, private keys
 * and webhooks), skipping obvious stand-ins via `madeUp`. Never returns the
 * secret value.
 */
export function findProviderSecrets(text: string): ProviderSecretHit[] {
  const seen = new Map<string, ProviderSecretHit>();
  for (const { rule, kind, pattern, counts } of PROVIDER_RULES) {
    let [line, counted] = [1, 0];
    for (const match of text.matchAll(pattern)) {
      const groups: Groups = match.groups ?? {};
      const value = groups.value ?? (match.at(-1) || match[0]);
      const at = match.index + match[0].lastIndexOf(value);
      const before = text.slice(Math.max(0, at - 80), at);
      if (madeUp(value, before) || (counts && !counts(value, groups, lineAt(text, match.index))))
        continue;
      for (; counted < match.index; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
      let endLine = line;
      const matchEnd = match.index + match[0].length;
      for (let cursor = match.index; cursor < matchEnd; cursor += 1)
        if (text.charCodeAt(cursor) === 10) endLine += 1;
      const key = `${line}:${rule}`;
      if (!seen.has(key)) seen.set(key, { line, endLine, rule, kind });
    }
  }
  return [...seen.values()].toSorted((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}
/** The secrets in `text`, one for each line, with the line and the kind and never the value. */
export function findSecrets(text: string): FoundSecret[] {
  const found = new Map<number, string>();
  for (const { kind, pattern, counts } of RULES) {
    // Matches come in order: each line is counted from the one before, so a long text is read once.
    let [line, counted] = [1, 0];
    for (const match of text.matchAll(pattern)) {
      const groups: Groups = match.groups ?? {};
      const value = groups.value ?? groups.quoted ?? (match.at(-1) || match[0]);
      const at = match.index + match[0].lastIndexOf(value);
      const before = text.slice(Math.max(0, at - 80), at);
      if (madeUp(value, before) || (counts && !counts(value, groups, lineAt(text, at)))) continue;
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
    'take the secret out of the message: the last commit with workit git commit --amend -m "<msg>", an older unpushed commit with git rebase -i (an agent asks the user first — including if it is someone else\'s rebased commit, where rebasing onto the untouched base or asking before rewriting is safer), a tag by making it again; replace the secret where it is used, if it was real. If it must go out, only the user can send it, in their own terminal, with --allow-secret "<why>"',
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
