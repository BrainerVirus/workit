// Redaction and bounding for text that comes back from a forge: CI logs,
// review comments, CLI stderr. All of it is untrusted data that an agent will
// read, so secrets are masked and the size is capped before it leaves core.

const R = "[REDACTED]";

// Token formats that are secrets wherever they appear.
const TOKEN_PATTERNS: readonly RegExp[] = [
  // GitHub tokens (classic, fine-grained, app, OAuth, refresh).
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/gu,
  // GitLab tokens, by every prefix GitLab documents
  // (https://docs.gitlab.com/security/tokens/#token-prefixes) and only those:
  // a bare `gl…-` also matches words such as `global-setup-teardown-hook`.
  /\b(?:glpat|gloas|gldt|glrtr|glrt|glcbt|glptt|glft|glimt|glagent|glwt|glsoat|glffct)-[A-Za-z0-9_-]{20,}/gu,
  // GitLab's session cookie.
  /\b_gitlab_session=[A-Za-z0-9%_-]{16,}/gu,
  /\bnpm_[A-Za-z0-9]{30,}/gu,
  // YouTrack and Hub permanent tokens: `perm:user.name.secret`, `perm-….….…`.
  /\bperm[:-][A-Za-z0-9+/=_-]{2,}\.[A-Za-z0-9+/=_-]{2,}\.[A-Za-z0-9+/=_-]{10,}/gu,
  // SonarQube: user, project and global analysis tokens.
  /\bsq[upa]_[0-9a-f]{40}/gu,
  /\bhf_[A-Za-z0-9]{30,}/gu,
  /\bpypi-[A-Za-z0-9_-]{50,}/gu,
  /\bdo[opr]_v1_[0-9a-f]{64}/gu,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}/gu,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/gu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/gu,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/gu,
  /\bAIza[0-9A-Za-z_-]{35}/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
];

// Slack/Discord webhooks: the path is the credential.
const WEBHOOK =
  /\b(https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks))\/[^\s"'<>]+/giu;

// Userinfo in any URL (`https://user:pw@`, `postgres://a:b:c@`, `https://tok@`).
// The scheme starts where its run starts: `\b` started a scan at every word of
// a long `a-a-a-…` run, which was quadratic.
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;

// `curl -u user:pass`, `--user user:pass`.
const CURL_USER = /(\s(?:-u|--user)(?:\s+|=))(["']?)[^\s"':]+:[^\s"']+\2/gu;

// Secret-ish keys in env dumps, YAML, JSON, headers and connection strings:
// DB_PASSWORD=…, "access_token": "…", X-Api-Key: …, PRIVATE-TOKEN: …,
// AccountKey=…; an optional auth scheme (Basic/Bearer) is kept.
// The key starts only where its name run starts, and the secret word is a
// lookahead bounded by that run: a scan from every inner `-` made a long
// `--a-a-a-…` run quadratic.
const NAME = "[A-Za-z0-9_.-]";
const KEY = String.raw`(?<!${NAME})(?=${NAME}*?(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|client[_-]?secret|credentials?|authorization|cookie|signature))${NAME}+`;
const ASSIGNMENT = new RegExp(
  String.raw`(?<![A-Za-z0-9])(["']?${KEY}["']?\s*[:=]\s*["']?)((?:bearer|basic|token|digest)\s+)?([^\s"',;&]+)`,
  "giu",
);

const BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/giu;

// A quoted value may contain spaces: password: "correct horse battery".
const QUOTED_ASSIGNMENT = new RegExp(
  String.raw`(?<![A-Za-z0-9])(["']?${KEY}["']?\s*[:=]\s*)(["'])([^"'\n]*[^\s"'][^"'\n]*)\2`,
  "giu",
);

// ~/.netrc: `machine h login u password p` (also split across lines).
const NETRC = /\b((?:machine|login)\s+\S+\s+(?:login\s+\S+\s+)?password\s+)\S+/giu;

// Secrets passed as CLI flags: sshpass -p X, mysql -pX / -p X.
const SSHPASS = /\b(sshpass\s+-p\s*)\S+/gu;
// mysql's `-pX` is masked after the line's first mysql. A lazy scan from every
// `mysql` to its `-p` was quadratic on a long line.
const MYSQL = /\bmysql(?:dump|admin|import|show)?\b/u;
const MYSQL_PASSWORD = /(\s-p)(?!\s|$)\S+/gu;
const maskMysql = (line: string): string => {
  const at = line.search(MYSQL);
  return at < 0 ? line : line.slice(0, at) + line.slice(at).replace(MYSQL_PASSWORD, `$1${R}`);
};

// The value after a long flag whose name carries a secret word, as a whole
// dash or underscore segment: `--password x`, `--client-secret=x`,
// `--API-KEY "a b"`. `--author` and `--tokens` are not secret names, and a
// following flag (`--token --json`) is not a value. A quote with no closing
// quote on its line masks the rest of the line. Over-masking a non-secret
// value (`--token-budget 5`, `--auth-method oauth`) is accepted as the safe
// default. An auth flag (`--authorization <scheme> x`) keeps its scheme and
// masks the credential; any other flag masks the scheme word too. The name is
// one run checked by a lookahead, so a long `--a-a-…` stays linear.
const SECRET_FLAG = new RegExp(
  String.raw`(?<![\w-])(--(?=[\w-]*?(?<![a-z0-9])(?:password|passwd|pwd|secret|token|api[-_]?key|auth|authorization|credentials?|private[-_]?key|access[-_]?key)(?![a-z0-9]))[\w-]+(?:\s+|=))((?:bearer|basic|token|digest)\s+(?![\s-]))?(?:(["'])(?:[^\n]*?\3|[^\n]*)|(?!-)[^\s"']+)`,
  "giu",
);

// Signed-URL and query-string credentials (Azure SAS `sig=`, `token=`, …).
const QUERY_SECRET =
  /([?&;](?:sig|signature|token|access_token|api_key|apikey|key|password|secret|client_secret|X-Amz-Signature|X-Goog-Signature)=)[^&\s#"']+/giu;

// A key block from BEGIN to END, or to the end of the text when truncated.
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu;

// Long base64 runs: redacted when they decode to a credential, or sit on a
// line that decodes base64 (`echo … | base64 -d`).
const BASE64 = /[A-Za-z0-9+/]{32,}={0,2}/gu;

// An OSC sequence ends at BEL and holds no ESC, so each scan stops at the
// next ESC (a scan to the end of the text from every `ESC ]` was quadratic).
const ANSI = new RegExp(
  String.raw`\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*\u0007`,
  "gu",
);

export const stripAnsi = (value: string): string => value.replace(ANSI, "");

const decodesToSecret = (blob: string): boolean => {
  if (/^[0-9a-f]+$/iu.test(blob)) return false; // hex: commit/tree ids
  let decoded: string;
  try {
    decoded = Buffer.from(blob, "base64").toString("utf8");
  } catch {
    return false;
  }
  if (!/^[\x20-\x7e\s]+$/u.test(decoded)) return false;
  return (
    TOKEN_PATTERNS.some((pattern) => new RegExp(pattern.source, "u").test(decoded)) ||
    /^[^\s:]{1,64}:[^\s]{6,}$/u.test(decoded.trim())
  );
};

/** Mask secrets and strip terminal escapes. Works on whole (multi-line) text. */
export function redactText(
  value: string,
  /** Leaves an assignment as it is: prose has ones that assign nothing ("Token: per user or per team?"). */
  keeps: (lead: string, given: string, at: number, whole: string) => boolean = () => false,
): string {
  let out = stripAnsi(value).replace(PRIVATE_KEY, "[REDACTED PRIVATE KEY]");
  out = out.replace(WEBHOOK, `$1/${R}`);
  out = out.replace(URL_USERINFO, `$1${R}@`);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, R);
  out = out.replace(CURL_USER, `$1$2${R}$2`);
  out = out.replace(BEARER, `$1${R}`);
  out = out.replace(QUOTED_ASSIGNMENT, (match, lead: string, quote: string, secret: string) =>
    secret.startsWith(R) ? match : `${lead}${quote}${R}${quote}`,
  );
  out = out.replace(NETRC, `$1${R}`);
  out = out.replace(SSHPASS, `$1${R}`);
  if (MYSQL.test(out)) out = out.split("\n").map(maskMysql).join("\n");
  out = out.replace(SECRET_FLAG, (match, flag: string, scheme?: string, quote?: string) => {
    const kept = scheme && /auth/iu.test(flag) ? scheme : "";
    const secret = match.slice(flag.length + kept.length);
    if (secret.startsWith(R)) return match;
    if (!quote) return `${flag}${kept}${R}`;
    const closed = secret.length > 1 && secret.endsWith(quote);
    return `${flag}${kept}${quote}${R}${closed ? quote : ""}`;
  });
  out = out.replace(QUERY_SECRET, `$1${R}`);
  out = out.replace(
    ASSIGNMENT,
    (match, lead: string, scheme: string | undefined, secret: string, at: number, whole: string) =>
      secret.startsWith(R) || (!scheme && keeps(lead, secret, at, whole))
        ? match
        : `${lead}${scheme ?? ""}${R}`,
  );
  return out
    .split("\n")
    .map((line) =>
      line.replace(BASE64, (blob) =>
        /\bbase64\b/iu.test(line) || decodesToSecret(blob) ? R : blob,
      ),
    )
    .join("\n");
}

// GitHub Actions prefixes every log line with an ISO timestamp; GitLab traces
// carry section markers and a leading timestamp/stream tag in newer runners.
const LINE_NOISE = /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?)?(?:\d{2}[A-Z]\s)?/u;
const GITLAB_SECTION = /section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]]*\])?\r?/gu;

// Where the failure ends: everything after is runner cleanup.
const FAILURE_END = [/##\[error\]Process completed with exit code/u, /^ERROR: Job failed\b/u];

const MAX_LINE = 400;

// The first line that looks like the actual failure: a strong marker (a
// test-runner failure, an assertion, a thrown error) wins over a weak one
// (any "failed"/"ERROR" mention, which passing tests also print).
const STRONG_ERROR =
  /^\s*(?:\(fail\)|FAIL\b|✗|✕|×|error(?:\[[A-Z0-9]+\])?:|[A-Za-z]*Error\b:|AssertionError|Traceback|panic:|Exception\b)/u;
const WEAK_ERROR = /\berror\b[:[]|\bERROR\b|\bFAIL(?:ED)?\b|\bfailed\b|\bassert/u;
// Passing test lines and summaries mention failure words without failing.
const NOT_FIRST_ERROR =
  /^\s*(?:\(pass\)|\(skip\)|\(todo\)|✓|✔|ok\b|PASS\b)|^\s*\d+ fail\b|##\[error\]Process completed|^\s*0 (?:errors?|fail)/u;

/** Lines of context kept before the first error. */
const LEAD = 3;

/**
 * A bounded, redacted view of a CI log: at most `lines` lines. Runner
 * cleanup after the failure marker is dropped. When the first error sits
 * before the final window, the view is the region around that first error,
 * a `…` gap, then the end of the log (where the summary and exit code are).
 */
export function logTail(text: string, lines: number): string[] {
  if (lines <= 0) return [];
  const cleaned = text
    .replace(GITLAB_SECTION, "")
    .split(/\r?\n/u)
    // A bare \r rewrites the line in a terminal (progress bars): keep what
    // was finally shown.
    .map(
      (raw) =>
        stripAnsi(raw)
          .split("\r")
          .findLast((part) => part.trim()) ?? "",
    )
    .map((raw) => raw.replace(LINE_NOISE, ""));
  // Redact the whole text so a secret spanning lines (a private key) goes.
  const all = redactText(cleaned.join("\n")).split("\n");
  let end = all.length;
  for (let index = all.length - 1; index >= 0; index -= 1)
    if (FAILURE_END.some((pattern) => pattern.test(all[index]))) {
      end = index + 1;
      break;
    }
  const kept = all.slice(0, end);
  while (kept.length > 0 && !kept[kept.length - 1].trim()) kept.pop();
  const cap = (value: string) => (value.length > MAX_LINE ? `${value.slice(0, MAX_LINE)}…` : value);
  const tailStart = Math.max(0, kept.length - lines);
  const find = (pattern: RegExp) =>
    kept.findIndex((value) => pattern.test(value) && !NOT_FIRST_ERROR.test(value));
  const strong = find(STRONG_ERROR);
  const first = strong >= 0 ? strong : find(WEAK_ERROR);
  if (first < 0 || first >= tailStart || lines < 8) return kept.slice(tailStart).map(cap);
  const headCount = Math.ceil((lines - 1) * (2 / 3));
  const from = Math.max(0, first - LEAD);
  const head = kept.slice(from, from + headCount);
  const tailCount = lines - 1 - head.length;
  const tailFrom = Math.max(from + head.length, kept.length - tailCount);
  const tail = kept.slice(tailFrom);
  return [...head, ...(tailFrom > from + head.length ? ["…"] : []), ...tail].map(cap);
}

/** One-line, redacted, length-capped text (review comment bodies). */
export function shortBody(value: string, max = 300): string {
  const flat = redactText(value).replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ---------------------------------------------------------------------------
// prose: what an agent writes to a person, kept beyond the answer it stood in

const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/gu;
const LINK = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>]+/giu;
/** A page number or a plain word says something; anything else in a query or fragment may be a code. */
const HARMLESS = /^(?:\d{1,6}|[a-z]{1,20}|[a-z]{1,15}(?:-[a-z]{1,15}){1,8}|[\w-]*\/[\w/-]*)$/iu;
const CODE_NAME = /(?:code|token|key|secret|password|pwd|otp|pin|sig|signature|state|session)$/iu;
/** A run of letters and digits as no word has: a reset code in a path. */
const CODE_RUN =
  /^(?=[^/]*\d)(?=[^/]*[a-z])(?:[\w-]*[a-z0-9]{16}[\w-]*|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu;

const maskLink = (link: string): string => {
  const at = link.search(/[?#]/u);
  const base = at < 0 ? link : link.slice(0, at);
  const tail = at < 0 ? "" : link.slice(at);
  const parts = base.split("/");
  const place = parts.map((part, index) =>
    index > 2 && CODE_RUN.test(part) && !/^(?:commits?|tree|blob)$/iu.test(parts[index - 1])
      ? R
      : part,
  );
  const rest = tail.replace(
    /([?&;#])([^=&;#]*)(?:=([^&;#]*))?/gu,
    (_all, mark: string, name: string, value?: string) => {
      if (value === undefined) return `${mark}${HARMLESS.test(name) || !name ? name : R}`;
      return `${mark}${name}=${HARMLESS.test(value) && !CODE_NAME.test(name) ? value : R}`;
    },
  );
  return `${place.join("/")}${rest}`;
};

const SECRET_WORD =
  "(?:passwords?|passwd|passphrase|passcode|pwd|pw|contraseñas?|contrasenas?|clave|senhas?|tokens?|secrets?|(?:api|access|private|license|licence)[ _-]?keys?|key|otp|pin)";
/** Words that follow "password" in a sentence about one. */
const ABOUT =
  "(?:for|of|on|in|at|to|from|with|by|and|or|if|so|as|is|are|was|be|has|have|will|can|should|must|the|a|an|this|that|it|its|you|we|i|now|today|again|before|after|when|until|once|first|here|there|too|only|not|expires?|expired|rotation|reset|change|changes|file|files|field|page|manager|policy|store|prompt|budget|limit|count|decision|question|point|name|names|value|values|pair|part|scope|de|del|para|en|y|o|es|está|que|se|con|hoy|ahora|antes|após|do|da|em|per|or|each|every|format|type|kind|length|size|strength|hash|hashing|hashes|rules?|form|input|hint|screen|login|generator|recovery|storage|owner|users?|teams?|ids?|usage|refresh|auth|bindings?|presses|entry|entries|required|optional|missing|invalid|valid|por|cada|ou|u)";
const SECRET_SAID = new RegExp(
  String.raw`(?<![\p{L}\w-])(${SECRET_WORD}(?:[^\S\n]+(?:is|es|é|to|a|now))?(?:[^\S\n]*[:=][^\S\n]*|[^\S\n]+)["'\x60]?)(?!${ABOUT}(?![\p{L}\w!@$%^&*]))(?!\[REDACTED)([\p{L}\w!@$%^&*+/=-][^\s"'\x60,;)]*)`,
  "giu",
);
const PASSPHRASE =
  "(?:passwords?|passwd|passphrase|passcode|pwd|pw|contraseñas?|contrasenas?|clave|senhas?)";
/** "password: four plain words": where it ends nobody knows, so the line goes. */
const PASSPHRASE_LINE = new RegExp(
  String.raw`(?<![\p{L}\w-])((?:${PASSPHRASE}|pass)["'\x60]?(?:[^\S\n]+(?:is|are|es|é))?[^\S\n]*[:=][^\S\n]*)[^\s][^\n]*`,
  "giu",
);
/** "the password for the lab is ana/secret": one slash and no file's ending. */
const USER_SECRET = new RegExp(
  String.raw`(?<![\p{L}\w-])(${PASSPHRASE}[^\n/]{0,40}?[\s"'\x60(])(?![\p{L}\w.@+-]+\/[^\s"'\x60,;)]*\.[a-z]{1,4}(?![\p{L}\w]))[\p{L}\w.@+-]+\/[^\s"'\x60,;)/]+(?![\p{L}\w/])`,
  "giu",
);
/** Letters, a digit and a sign in one word: how passwords look. */
const PASSWORD_LIKE =
  /(?<![^\s"'(])(?=[^\s]{0,40}[a-z])(?=[^\s]{0,40}\d)(?=[^\s]{0,40}[!$%^&])[\w!$%^&@*#.-]{6,40}(?![^\s"'),.;])/giu;

/** redactText for each text in `value`, however deep, names of fields left as they are. */
export const redactDeep = <Value>(value: Value): Value => {
  if (typeof value === "string") return redactText(value) as Value;
  if (Array.isArray(value)) return value.map(redactDeep) as Value;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, each]) => [name, redactDeep(each)]),
  ) as Value;
};

const FAMILY = new RegExp(String.raw`(?<![\p{L}\w])(?:${PASSPHRASE}|pass)(?![\p{L}\w])`, "iu");
/** A word of a sentence: no digit, no sign and no capital inside, and not long. */
const PLAIN = /^["'\x60]?\p{L}\p{Ll}{0,18}["'\x60]?[?.!:]*$/u;
/** Whether the sentence that goes on at `at` asks something. */
const isAsked = (whole: string, at: number): boolean =>
  /^[^\n]*?(?:\?|[.!](?=\s|$)|$)/mu.exec(whole.slice(at))?.[0].endsWith("?") === true;
/** "use token abcdef": the word is what to use. */
const HANDED =
  /(?<!\p{L})(?:use|using|enter|type|paste|with|usa|con|ingresa)[^\S\n]+(?:the[^\S\n]+|my[^\S\n]+|el[^\S\n]+|la[^\S\n]+)?$/iu;

/**
 * Whether `given`, after `lead`, is only the next word of a sentence. What looks
 * like a secret never is. A plain word is one after "password", unless that is
 * in a question; after "key", "token", "pin" it is none, unless it is handed over.
 */
const isNextWord = (lead: string, given: string, at: number, whole: string): boolean => {
  if (!PLAIN.test(given)) return false;
  if (isAsked(whole, at)) return true;
  // `api_key: abc` is a line of a file, "API key: per user" is not.
  return (
    !FAMILY.test(lead) &&
    !/[_.-]/u.test(lead) &&
    !HANDED.test(whole.slice(Math.max(0, at - 40), at))
  );
};

/**
 * redactText for an agent's sentences: also addresses, codes in links and what
 * looks like the value after "password" or "key". What must not be kept in doubt
 * asks `talksOfSecret` instead.
 */
export const redactProse = (value: string): string =>
  redactText(
    value.replace(PASSPHRASE_LINE, (all, lead: string, at: number, whole: string) =>
      isAsked(whole, at) &&
      all
        .slice(lead.length)
        .split(/\s+/u)
        .every((word) => PLAIN.test(word.replace(/[,;]$/u, "")))
        ? all
        : `${lead}${R}`,
    ),
    isNextWord,
  )
    .replace(USER_SECRET, `$1${R}`)
    .replace(EMAIL, "[e-mail]")
    .replace(LINK, maskLink)
    .replace(SECRET_SAID, (all, lead: string, given: string, at: number, whole: string) =>
      isNextWord(lead, given, at, whole) ? all : `${lead}${R}`,
    )
    .replace(PASSWORD_LIKE, R);

/** What only a secret is called, in three languages. */
const NAMES_SECRET =
  /(?<![\p{L}\w$])(?:passwords?|passwd|passphrases?|passcodes?|passw|pswd|psw|pwd|pw|contrase[nñ]as?|claves?|senhas?|credentials?|credenciales|credenciais|secrets?|secretos?|segredos?|otp|pin[ -]?code|(?:api|access|private|secret|ssh|gpg|licen[cs]e|encryption|signing|auth|login|recovery)[ _-]?(?:keys?|tokens?|codes?)|(?:bearer|refresh)[ _-]?tokens?)(?![\p{L}\w])/iu;
/** "pin", "key", "token" and "pass" are also other things: only with what makes them a secret. */
const SAYS_SECRET =
  /(?<![\p{L}\w-])(?:(?:my|your|his|her|their|our|mi|tu|su|el|meu|minha|seu|o|door|card|sim|phone|new|nuevo) pin(?![\p{L}\w-])|pin(?:[^\S\n]+(?:is|es|é|number)(?![\p{L}\w])|[^\S\n]*[:=]|[^\S\n]+\d)|(?:key|token|llave|chave)(?:[^\S\n]+(?:is|es|é)(?![\p{L}\w])|[^\S\n]*[:=])[^\S\n]*\S|(?:my|your|mi|tu|meu|the) (?:key|token)(?![\p{L}\w-])|pass(?:[^\S\n]+(?:is|es|é)(?![\p{L}\w])|[^\S\n]*[:=]))/iu;
/** "pass gatito", never "the tests pass" or "pass it on". */
const PASS_WORD = new RegExp(
  String.raw`(?<![\p{L}\w-])pass[^\S\n]+(?!(?:${ABOUT}|all|both|along|down|up|over|through|these|those|them|their|my|your|our|me|us|every|each|no|some|any|more|again|locally|without|under|also|but|when|que|rate|props?|args?|flags?|options?)(?![\p{L}\w]))[\p{L}\w]`,
  "iu",
);

const NAMED = ["password", "passphrase", "passcode", "contrasena", "credential", "credencial"];
const DIGIT_LETTERS: Readonly<Record<string, string>> = {
  0: "o",
  1: "i",
  3: "e",
  4: "a",
  5: "s",
  "@": "a",
  $: "s",
};
/** Close to one of them and another word. */
const NOT_NAMED = /^(?:passports?|presidential)$/u;

/** How many letters to add, take, change or swap make `a` into `b`; more than `most` counts as `most + 1`. */
const editsBetween = (a: string, b: string, most: number): number => {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let [older, last] = [[] as number[], Array.from({ length: b.length + 1 }, (_, at) => at)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j], older[j - 2] + 1);
    }
    [older, last] = [last, row];
  }
  return last[b.length];
};

/** "pasword", "p4ssword", "pass word", "contrasenia": a word of a password, misspelled. */
const misspelled = (text: string): boolean => {
  const words = (
    text
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z\d@$]+/gu) ?? []
  ).map((word) =>
    /[a-z]/u.test(word) ? word.replace(/[01345@$]/gu, (sign) => DIGIT_LETTERS[sign]) : "",
  );
  return words.some((word, at) =>
    [word, word.startsWith("pas") ? word + (words[at + 1] ?? "") : ""].some(
      (each) =>
        each.length >= 6 &&
        each.length <= 13 &&
        !NOT_NAMED.test(each) &&
        NAMED.some((name) => editsBetween(each, name, 2) <= 2),
    ),
  );
};

const CODE = "(?:code|c[oó]digo|pin|otp|passcode|token)";
const NUMBER = String.raw`(?<![\d.#])(?:\d{4,8}|\d{3}[ -]\d{3,4})(?![\d.]\d)`;
/** "the code is 482913", "482 913 is the code". */
const CODE_NUMBER = new RegExp(
  String.raw`(?<!\p{L})${CODE}(?!\p{L})[^\d\n]{0,24}${NUMBER}|${NUMBER}[^\d\n]{0,24}(?<!\p{L})${CODE}(?!\p{L})`,
  "iu",
);
/** "admin / hunter2x", "user: ana". */
const USER_VALUE =
  /(?<![\p{L}\w/.-])(?:user(?:name)?|admin|root|login|usuario|usu[aá]rio)(?:[^\S\n]+[/|][^\S\n]+|[^\S\n]*[:=][^\S\n]*)[\p{L}\w]/iu;

/** Words of sentences that no list of recovery words has (BIP 39). */
const SENTENCE = new Set(
  "the and for but not with from your our its was were are has his her how why which who would could does did los las una unos con por para que como del mas pero esta este esto sin sobre uma uns umas com sem mais mas isso essa esse nao tambem tem dos das".split(
    " ",
  ),
);
/** Twelve or more plain short words in a row: a recovery phrase. */
const recoveryPhrase = (text: string): boolean => {
  let run = 0;
  for (const word of text.replace(/\d+[.)]?/gu, " ").split(/[\s,]+/u)) {
    if (!word) continue;
    run = /^[a-z]{3,8}$/u.test(word) && !SENTENCE.has(word) ? run + 1 : 0;
    if (run >= 12) return true;
  }
  return false;
};

/**
 * Whether `text` may talk of a password, a key, a code or a pin, or be one. In
 * doubt it does. A help and no guarantee: no list knows every way to write one.
 */
export const talksOfSecret = (text: string): boolean =>
  NAMES_SECRET.test(text) ||
  SAYS_SECRET.test(text) ||
  PASS_WORD.test(text) ||
  // "PIN" is one, "pin the version" is not.
  /(?<![\p{L}\w])PIN(?![\p{L}\w])/u.test(text) ||
  CODE_NUMBER.test(text) ||
  USER_VALUE.test(text) ||
  misspelled(text) ||
  recoveryPhrase(text);

/** A code that somebody gets or types, not the code of a program. */
const LOGIN_CODE =
  /(?<!\p{L})(?:(?:verification|security|confirmation|login|sign-in|one[- ]time|2fa|mfa|two-factor|sms|e?-?mail(?:ed)?|access|pairing|device|reset|backup|digit) codes?|codes? (?:you (?:got|get|received|see)|(?:that )?(?:was|is|were) sent|from (?:your|the) (?:app|phone|e?-?mail|sms|message))|(?:enter|type|send me|tell me|give me|paste|what(?:'s| is)) the code|c[oó]digo (?:de (?:verifica|segur|acces|acess|confirma)|que (?:te|le|lleg|receb|recib)))/iu;
const ASKS =
  /\?|(?<!\p{L})(?:send|enter|type|paste|give|tell|share|provide|need|reply with|set|put|env[ií]a|escribe|ingresa|p[aá]same|dime|dame|necesito|manda|informe|digite|me diga|preciso)(?!\p{L})/iu;

/** Whether the end of an agent's answer asks for a password, a code, a key or a pin: then the reply may be one. */
export const asksForSecret = (answer: string): boolean =>
  answer
    .slice(-1500)
    .split(/(?<=[.?!])\s+|\n+/u)
    .some(
      (sentence) => (talksOfSecret(sentence) || LOGIN_CODE.test(sentence)) && ASKS.test(sentence),
    );
