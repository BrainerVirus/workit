// Redaction and bounding for text that comes back from a forge: CI logs,
// review comments, CLI stderr. All of it is untrusted data that an agent will
// read, so secrets are masked and the size is capped before it leaves core.

const R = "[REDACTED]";

// Token formats that are secrets wherever they appear.
export const TOKEN_FORMS: readonly (readonly [kind: string, form: RegExp])[] = [
  // GitHub tokens (classic, fine-grained, app, OAuth, refresh).
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/gu],
  // GitLab tokens, by every prefix GitLab documents
  // (https://docs.gitlab.com/security/tokens/#token-prefixes) and only those:
  // a bare `gl…-` also matches words such as `global-setup-teardown-hook`.
  [
    "a GitLab token",
    /\b(?:glpat|gloas|gldt|glrtr|glrt|glcbt|glptt|glft|glimt|glagent|glwt|glsoat|glffct)-[A-Za-z0-9_-]{20,}/gu,
  ],
  // GitLab's session cookie.
  ["a GitLab session", /\b_gitlab_session=[A-Za-z0-9%_-]{16,}/gu],
  ["an npm token", /\bnpm_[A-Za-z0-9]{30,}/gu],
  // YouTrack and Hub permanent tokens: `perm:user.name.secret`, `perm-….….…`.
  [
    "a YouTrack token",
    /\bperm[:-][A-Za-z0-9+/=_-]{2,}\.[A-Za-z0-9+/=_-]{2,}\.[A-Za-z0-9+/=_-]{10,}/gu,
  ],
  // SonarQube: user, project and global analysis tokens.
  ["a SonarQube token", /\bsq[upa]_[0-9a-f]{40}/gu],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/gu],
  ["a PyPI token", /\bpypi-[A-Za-z0-9_-]{50,}/gu],
  ["a DigitalOcean token", /\bdo[opr]_v1_[0-9a-f]{64}/gu],
  ["a SendGrid key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}/gu],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/gu],
  ["an AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu],
  ["an API key (sk-)", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/gu],
  ["a Stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/gu],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}/gu],
  // Google OAuth: access tokens and client secrets.
  ["a Google OAuth token", /\bya29\.[A-Za-z0-9_-]{20,}/gu],
  ["a Google OAuth secret", /\bGOCSPX-[A-Za-z0-9_-]{20,}/gu],
  // Shopify: admin, custom app and private app tokens, shared secrets.
  ["a Shopify token", /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}/gu],
  ["a JSON web token", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu],
];
const TOKEN_PATTERNS = TOKEN_FORMS.map(([, form]) => form);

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
  /** Leaves an assignment, a `bearer` or a netrc match as it is: only `redactProse` passes it. */
  keeps: (lead: string, given: string, at: number, whole: string) => boolean = () => false,
): string {
  let out = stripAnsi(value).replace(PRIVATE_KEY, "[REDACTED PRIVATE KEY]");
  out = out.replace(WEBHOOK, `$1/${R}`);
  out = out.replace(URL_USERINFO, `$1${R}@`);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, R);
  out = out.replace(CURL_USER, `$1$2${R}$2`);
  out = out.replace(BEARER, (match, lead: string, at: number, whole: string) =>
    keeps(lead, match.slice(lead.length), at, whole) ? match : `${lead}${R}`,
  );
  out = out.replace(QUOTED_ASSIGNMENT, (match, lead: string, quote: string, secret: string) =>
    secret.startsWith(R) ? match : `${lead}${quote}${R}${quote}`,
  );
  out = out.replace(NETRC, (match, lead: string, at: number, whole: string) =>
    keeps(lead, match.slice(lead.length), at, whole) ? match : `${lead}${R}`,
  );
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
/** "react@19.1.0", which is no address. */
const PACKAGE = /@v?\d+(?:\.\d+){1,2}(?:-[a-z]+(?:\.\d+)?)?\.?$/iu;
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
  "(?:passwords?|passwd|passphrase|passcode|pwd|pw|contraseñas?|contrasenas?|clave|senhas?|tokens?|secrets?|(?:api|access|private|license|licence)[ _-]?keys?|key|otp|pin|pass)";
/** Words that follow "password" in a sentence about one. */
const ABOUT =
  "(?:for|of|on|in|at|to|from|with|by|and|or|if|so|as|is|are|was|be|has|have|will|can|should|must|the|a|an|this|that|it|its|you|we|i|now|today|again|before|after|when|until|once|first|here|there|too|only|not|expires?|expired|rotation|reset|change|changes|file|files|field|page|manager|policy|store|prompt|budget|limit|count|decision|question|point|name|names|value|values|pair|part|scope|de|del|para|en|y|o|es|está|que|se|con|hoy|ahora|antes|após|do|da|em)";
/** The secret's name, a verb or "to" that may hand over, and the word after it. A second name is looked at by itself. */
const SECRET_SAID = new RegExp(
  String.raw`(?<![\p{L}\w-])(?<name>${SECRET_WORD})(?:[^\S\n]+(?<link>(?:is|are|was|es|son|era|é|são)(?:[^\S\n]+(?:now|still|ahora|agora))?|to|a)(?![\p{L}\w])|(?![^\S\n]+${SECRET_WORD}(?![\p{L}\w])))(?<sep>[^\S\n]*[:=][^\S\n]*|[^\S\n]+)(?<quote>["'\x60]?)(?!\[REDACTED)(?<given>[\p{L}\w!@$%^&*+/=-][^\s"'\x60,;)]*)`,
  "giu",
);
const PASSPHRASE =
  "(?:passwords?|passwd|passphrase|passcode|pwd|pw|contraseñas?|contrasenas?|clave|senhas?)";
/** "password: four plain words": where it ends nobody knows, so the line goes. */
const PASSPHRASE_LINE = new RegExp(
  String.raw`(?<![\p{L}\w-])((?:${PASSPHRASE}|(?:wi-?fi|user|login|admin|root|my|your|the|lab|db|mi|tu|la)[^\S\n]+pass)["'\x60]?(?:[^\S\n]+(?:is|are|es|é))?[^\S\n]*[:=][^\S\n]*)[^\s][^\n]*`,
  "giu",
);
/** "the password for the lab is ana/secret", "the password ana/secret": one slash and no file's ending. */
const USER_SECRET = new RegExp(
  String.raw`(?<![\p{L}\w-])(${PASSPHRASE}(?:[^\n/.?!]{0,40}?[^\S\n](?:is|are|es|é)|[:=])?[\s"'\x60(]+)(?![\p{L}\w.@+-]+\/[^\s"'\x60,;)]*\.[a-z]{1,4}(?![\p{L}\w]))[\p{L}\w.@+-]+\/[^\s"'\x60,;)/]+(?![\p{L}\w/])`,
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

// The rule for a word behind "password", "token", "key" or "pin" in a sentence,
// by what speaks for a value:
//
// 1. An assignment (`:` or `=`), a quote, or a word that looks like a secret
//    (`looksSecret`) is masked wherever it stands.
// 2. A person chooses a password or a pin, so a plain word can be one: it is
//    masked where the sentence hands it over ("the password is hunter", "use
//    password sunshine", "change the pin to gatito"). There, and only there, a
//    word that describes ("is wrong", "use the password form") stays, and one
//    that no list or ending knows is masked.
// 3. Any other plain word stays: "Which password rule?", "the token to use". A
//    machine makes tokens and keys, and none of those is a plain word.
//
// 4. A login hands its password over: "user ana, password hunter" (`besideLogin`).
//
// So "the password hunter works" and "the token is zebra" show their word.

/** What a machine makes. */
const MACHINE_MADE = /^(?:tokens?|(?:(?:api|access|private|licen[cs]e)[ _-]?)?keys?)$/iu;

const wordSet = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/u));

/** Words that hold a sentence together: none is a value. The lists are without accents, see `folded`. */
const GLUE = wordSet(
  `for of on in at to from with without by via per and or nor but if so as than then is are was were be been has have had
  do does did will would can could may might should must need needs the a an this that these those it its they them you
  we i he she my your our their his her what which who whom whose where why how when while until unless because since
  before after during now today again once twice first last next here there too also only just still not never always
  already yet soon maybe below above inside outside between instead anymore away together everywhere anywhere elsewhere
  back out up down over off about into like something someone anything nothing everything one two three four five six
  seven eight nine ten twelve another any no none every each all both some more less most much many enough very quite
  really rather almost part half de del para en y e o u es son era esta estan ser que se con com sin sem por como si nao
  na nos nas da dos das em um uma un una uno el la los las lo le su tu mi ya aun solo tambien siempre nunca muy mas menos
  muito mais ainda ja sempre debajo encima arriba abajo embaixo acima abaixo novamente hoy ahora antes despues luego aqui
  ahi alli donde cuando mientras hasta desde entre algo nada todo toda todos todas hoje agora depois ali onde quando ate
  tambem foi fue ha han tiene tienen tem debe deben deve devem puede pueden pode podem va vai cada otro otra outro outra
  tres cuatro cinco seis ocho duas dois quatro oito`,
);
/** How a password, a key or a token can be. */
const STATE = wordSet(
  `wrong right missing invalid valid empty blank set unset null undefined new old same different unique weak strong short
  long shorter longer stronger weaker better worse easier safer newer older public private secret local global remote
  safe unsafe secure insecure ready gone lost found known unknown correct incorrect ok okay fine good bad best dead stale
  live active inactive optional mandatory available unavailable obsolete visible hidden broken intact plain read written
  sent kept held seen shown given taken used due late wide big small large huge tiny full high low hard easy cheap
  expensive simple complex common random fixed static dynamic real fake true false current previous default temporary
  permanent numeric composite single multiple identical equal similar free open clear redundant present absent expire reset zero cero use
  enter rotate sensitive specific important pending expiring failing working changing primary main stolen forgotten bound
  chosen made built split cut put stuck left frozen overwritten rewritten copied lower upper confusing numerica numerico
  insegura inseguro confusa confuso minusculas mayusculas maiusculas primaria primario principal mala malo mal buena
  bueno bien bom boa bem incorrecta incorrecto correcta correcto incorreta incorreto correta correto errada errado
  invalida invalido valida valido vacia vacio vazia vazio nueva nuevo nova novo vieja viejo velha velho antigua antiguo
  antiga antigo actual atual misma mismo mesma mesmo igual iguales iguais distinta distinto diferente debil fuerte fraca
  fraco forte corta corto larga largo curta curto longa longo secreta secreto publica publico privada privado unica unico
  segura seguro lista listo pronta pronto opcional obligatoria obligatorio obrigatoria obrigatorio necesaria necesario
  necessaria necessario temporal temporaria temporario maestra mestra vigente pendiente pendente importante facil dificil
  simples grande pequena rota roto suficiente requerida requerido compartida compartido salva salvo`,
);
/** What a password, a key or a token has, or is a part of. */
const THING = wordSet(
  `rule page file field form box column row list table view screen dialog window prompt input manager vault store storage
  policy reset change check strength length size limit count format type kind name value pair hash salt header color
  colour layout template component minimum maximum auth login logout signup flow step entry generator hint flag option
  setting variable parameter handler helper hook event test session error failure message warning text label title button
  toggle tab menu link url path section role id expiry age history icon mask pad digit character letter server service
  provider database owner user team access request response protection encryption regla pagina archivo campo formulario
  pantalla gestor limite formato tipo nombre valor longitud regra arquivo tela gerenciador nome tamanho`,
);
/** "expired", "readable", "passwordless"; not "hundred" or "alfred". */
const STATE_ENDING =
  /^\p{L}{2,}(?:(?<![bcdfghjklmnpqtvwxz]r)ed|able|ible|avel|ivel|less|mente|(?:al|ent|ant|at|ous|iv|ow|ick|ful)e?ly)$/u;
/** "currently valid", "expiring soon", "guardada en …": alone they are also names of things ("butterfly", "morning", "helado"). */
const LEADING_ENDING = /^\p{L}{3,}(?:[aeiou]ly|[bdlntw]ly|ing|[ai]d[oa]s?)$/u;
/** "rotation", "handling"; not "station" or "spring". */
const THING_ENDING = /^\p{L}{4,}(?:tions?|cion(?:es)?|coes|cao|ing|[ai]d[oa]s?)$/u;

/**
 * Whether the word only tells about the secret. `after` is what follows it;
 * `things` where a noun can stand too ("use the token cache").
 */
const describes = (given: string, after: string, things: boolean): boolean => {
  const word = folded(given);
  const goesOn = !/[.?!:]$/u.test(given) && /^[^\S\n]+\p{L}/u.test(after);
  const known = (each: string) =>
    GLUE.has(each) ||
    STATE.has(each) ||
    STATE_ENDING.test(each) ||
    (goesOn && LEADING_ENDING.test(each)) ||
    (things && (THING.has(each) || THING.has(each.replace(/s$/u, "")) || THING_ENDING.test(each)));
  // "read/write" tells, "ana/secret" does not; "case-sensitive" does by its end.
  return word.split("/").every((part) => known(part) || known(part.split("-").at(-1) ?? part));
};

/** Whether `word` holds a sentence together or tells how something is: small and without accents. */
export const isListedWord = (word: string): boolean => GLUE.has(word) || STATE.has(word);

/** The word without the marks of a sentence or of Markdown around it. */
const bare = (given: string): string =>
  given.replace(/^[*_~]{1,3}(?=\p{L})/u, "").replace(/[*_~?.!:…\])}>»”’]+$/u, "");

/** As the lists have it: small and without accents. */
const folded = (given: string): string =>
  bare(given).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Up to three words in one, each as words are written: "read-only", "and/or", "API". */
const WORDS =
  /^(?:\p{L}\p{Ll}{0,19}|\p{Lu}{2,4}s?)(?:[-/’](?:\p{L}\p{Ll}{0,19}|\p{Lu}{2,4}s?)){0,2}$/u;
/** Nobody can say it, or it is a row of the keyboard or the alphabet. */
const UNSPEAKABLE =
  /[bcdfghjklmnpqrstvwxz]{6}|^[bcdfghjklmnpqrstvwxz]{5,}$|^(?:qwert|asdf|zxcv|abcd)/iu;
/** "2", "6-digit", "3rd", "30d", "2.4.0", "e.g", "docs/a1.md". */
const SMALL_TALK =
  /^(?:\d{1,2}|\d{1,3}(?:-\p{Ll}+|st|nd|rd|th|ms|min|[smhdk])|v?\d{1,3}(?:\.\d{1,3}){1,2}|\p{Ll}\.\p{Ll}|(?:[\w.@-]+\/)+[\w-]+\.[a-z]{2,4})$/u;

/** "GitHub", "TypeScript", "react@19.1.0". */
const PRODUCT = /^(?:\p{Lu}\p{Ll}{1,9}\p{Lu}\p{Ll}{1,9}|[a-z][a-z-]*@v?\d+(?:\.\d+){1,2})[.?]?$/u;

/** A digit, a sign, a capital inside, a great length or letters nobody can say: no word of a sentence. */
export const looksSecret = (given: string): boolean => {
  const word = bare(given);
  if (!/[\p{L}\p{N}]/u.test(word)) return word.length > 3;
  if (SMALL_TALK.test(word)) return false;
  return !WORDS.test(word) || word.split(/[-/’]/u).some((part) => UNSPEAKABLE.test(part));
};

/** "use token …", "with my pin …", "log in with the lab password …"; never "with a password …". */
const HANDS_OVER =
  /(?<!\p{L})(?:use|uses|used|using|try|enter|type|paste|with|set|usa|usar|usando|utiliza|con|com|ingresa|ingrese|escribe|pon|prueba|digite|digita|coloque)[^\S\n]+(?:(?:the|my|your|our|this|el|la|mi|tu|su|esta|este|o|a|minha|meu|sua|seu|essa|esse)[^\S\n]+(?:\p{L}+[^\S\n]+)?)?$/iu;
/** "change the password to …". */
const CHANGES =
  /(?<!\p{L})(?:set|reset|change|changed|update|updated|rotate|rotated|switch|switched|cambi(?:a|ar|e|é|o|ó|amos)|pon|actuali(?:za|zar|cé|zó)|mud(?:a|ar|e|ei|ou)|tro(?:ca|car|que|quei|cou)|alter(?:a|ar|e|ei|ou))(?!\p{L})[^\n.?!;]*$/iu;
/** "Which password is …", "a token is …": of no certain one. */
const ANY_ONE =
  /(?:(?<!\p{L})(?:which|what|whose|an?|any|no|every|each|qu[eé]|cu[aá]l|qual|un|una|um|uma|cada|ning[uú]n|ninguna|nenhuma?)|^)[^\S\n]+$/iu;
/** "to use the new one": what has an object is a verb. */
const OBJECT =
  /^[^\S\n]+(?:the|an?|it|them|this|that|these|my|your|our|its|their|la|el|los|las|un|una)(?!\p{L})/iu;
/** "is part of", "is older than": what goes on so is no value. */
const GOES_ON = /^[^\S\n]+(?:of|de|than|que)(?!\p{L})/iu;
const SCHEME = /^(?:bearer|basic|digest)$/iu;

/** "key", "token" and "pin" are also ordinary things: a choice may follow their colon. */
const ORDINARY_COLON =
  /^(?:(?:api|access|private|licen[cs]e) )?(?:keys?|tokens?|pin|otp):[^\S\n]+$/iu;
/** "… or …?", not "…, or not?". */
const CHOICE = /\s(?:or|o|u|ou)\s+(?!(?:not|no|n[aã]o)(?!\p{L}))[^?]*\?$/iu;
/** "API key: per user or per team?", where the sentence begins with it. */
const offersChoice = (lead: string, given: string, at: number, whole: string): boolean => {
  if (!ORDINARY_COLON.test(lead) || looksSecret(given) || SCHEME.test(given)) return false;
  const from = at + lead.length;
  // Only what is near: the whole text for each match made a long one quadratic.
  const rest = /^[^\n]*?(?:\?|[.!](?=\s|$)|$)/mu.exec(whole.slice(from, from + 200))?.[0] ?? "";
  const before = `${at > 20 ? "" : "\n"}${whole.slice(Math.max(0, at - 20), at)}`;
  return /[.?!\n]\s*¿?$/u.test(before) && CHOICE.test(rest);
};

/** What `redactText` may leave in a sentence: see the rule above. */
const keepsWord = (lead: string, given: string, at: number, whole: string): boolean => {
  if (/^bearer\s/iu.test(lead)) return !looksSecret(given) && describes(given, "", true);
  // "the login and password fields" is no line of a .netrc; SECRET_SAID looks at it again.
  const between = /^(?:machine|login)\s+(\S+)\s+password\s+$/iu.exec(lead)?.[1];
  if (between) return GLUE.has(folded(between));
  return offersChoice(lead, given, at, whole);
};

const LOGIN = String.raw`(?:user(?:[ _-]?name)?|login|account|usu[aá]rio|cuenta|conta|correo|e-?mail|credentials|credenciales|credenciais|(?:in|on|login|connect(?:ed)?|entr[aeo]r?|sesi[oó]n|acced[ae]|acess[ae]|conect[ae])[^\S\n]+(?:as|como))`;
const AND = String.raw`(?:[^\S\n]*[,;/|&(][^\S\n]*|[^\S\n]+)(?:(?:and|with|has|y|con|tiene|e|com|tem)[^\S\n]+)?(?:(?:the|its|la|su|a|sua)[^\S\n]+)?`;
/** "user ana, ", "sign in as ana, ", "credentials are ana and ", "login ana with ", "[e-mail] / ", "10.0.0.5, ", "admin, ". */
const LOGIN_BEFORE = new RegExp(
  String.raw`(?:(?<!\p{L})${LOGIN}(?:[^\S\n]+(?:is|are|es|son|é|são)[^\S\n]+|[^\S\n]*[:=][^\S\n]*|[^\S\n]+)(?<who>[^\s,;/|&()]+)${AND}|(?:\[e-mail\]|(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|[a-z]+:\/\/[^\s,;]+)${AND}|(?<!\p{L})(?:admin|administrator|root)(?:[^\S\n]+(?:account|user|login))?(?:[^\S\n]*[,;/|&(][^\S\n]*|[^\S\n]+(?:and|with|has|y|con|tiene|e|com|tem)[^\S\n]+))$`,
  "iu",
);
/** ", user ana", " for user ana", " (login ana)". */
const LOGIN_AFTER = new RegExp(
  String.raw`^[^\S\n]*(?:[,;/|&(][^\S\n]*)?(?:(?:and|for|y|para|e|of|de|with|con|com)[^\S\n]+)?(?:(?:the|el|la|o|a)[^\S\n]+)?${LOGIN}(?:[^\S\n]+(?:is|es|é)[^\S\n]+|[^\S\n]*[:=][^\S\n]*|[^\S\n]+)(?<who>[^\s,;/|&()]+)`,
  "iu",
);
/** Whether a login stands right before the secret's name or right after its value: "the user and password form" names none. */
const besideLogin = (before: string, given: string, after: string): boolean =>
  !describes(given, after, true) &&
  [LOGIN_BEFORE.exec(before), LOGIN_AFTER.exec(after)].some(
    (found) => found && !(found.groups?.who && describes(found.groups.who, " x", true)),
  );

/** One of the words of ABOUT alone. */
const ABOUT_ONE = new RegExp(String.raw`^${ABOUT}(?![\p{L}\w!@$%^&*])`, "iu");

type Said = {
  name: string;
  before: string;
  link: string;
  sep: string;
  quote: string;
  given: string;
  after: string;
};

const isValue = ({ name, before, link, sep, quote, given, after }: Said): boolean => {
  // "the tests pass", "user ana pass hunter".
  if (/^pass$/iu.test(name))
    return !link && !given.startsWith("=") && besideLogin(before, given, after);
  // "key: value pairs".
  if (/[:=]/u.test(sep)) return !ABOUT_ONE.test(given);
  // "pin GitHub Actions", "pin react@19.1.0": the verb, and no pin looks so.
  if (looksSecret(given)) return !(/^pin$/iu.test(name) && !link && !quote && PRODUCT.test(given));
  if (quote) return Boolean(link) || !GLUE.has(folded(given));
  if (SCHEME.test(given) && /^[^\S\n]+\p{L}/u.test(after))
    return !OBJECT.test(after) && !GLUE.has(/\p{L}+/u.exec(after)?.[0].toLowerCase() ?? "");
  if (MACHINE_MADE.test(name)) return false;
  if (/^(?:to|a)$/iu.test(link))
    return CHANGES.test(before) && !OBJECT.test(after) && !describes(given, after, false);
  // The "a" of "a senha" is "the".
  const anyOne =
    ANY_ONE.test(before) && !(/^senha/iu.test(name) && /(?<!\p{L})a\s+$/iu.test(before));
  if (link) return !anyOne && !GOES_ON.test(after) && !describes(given, after, false);
  // "set the pin colour to red" sets the colour.
  if (/(?<!\p{L})set\s/iu.test(before) && /^[^\S\n]+to(?!\p{L})/iu.test(after)) return false;
  return (
    (HANDS_OVER.test(before) || besideLogin(before, given, after)) && !describes(given, after, true)
  );
};

/** Masks what a sentence says as a value; `only` limits it to these names. */
const maskSaid = (text: string, only?: RegExp): string =>
  text.replace(SECRET_SAID, (...found) => {
    const { name, link = "", sep, quote, given } = found.at(-1) as Record<string, string>;
    const [all, whole, at] = [found[0], found.at(-2) as string, found.at(-3) as number];
    if (only && !only.test(name)) return all;
    const said = {
      before: whole.slice(Math.max(0, at - 80), at),
      after: whole.slice(at + all.length, at + all.length + 40),
      name,
      link,
      sep,
      quote,
      given,
    };
    if (!isValue(said) || (!link && offersChoice(`${name}${sep}`, given, at, whole))) return all;
    return `${all.slice(0, all.length - given.length)}${R}`;
  });

const CHOSEN = new RegExp(`^${PASSPHRASE}$`, "iu");
/** Whether a line says a password in words: "the password is hunter", "user ana, password hunter". */
export const handsOverPassword = (line: string): boolean => maskSaid(line, CHOSEN) !== line;

/**
 * redactText for an agent's sentences: also addresses, codes in links and a
 * value behind "password" or "key", by the rule above. What must not be kept in
 * doubt asks `talksOfSecret` instead.
 */
export const redactProse = (value: string): string =>
  maskSaid(
    redactText(value.replace(PASSPHRASE_LINE, `$1${R}`), keepsWord)
      .replace(USER_SECRET, (all, lead: string) => {
        const pair = all.slice(lead.length);
        return !looksSecret(pair) && describes(pair, "", true) ? all : `${lead}${R}`;
      })
      .replace(EMAIL, (all) => (PACKAGE.test(all) ? all : "[e-mail]"))
      .replace(LINK, maskLink),
  ).replace(PASSWORD_LIKE, R);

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

// ---------------------------------------------------------------------------
// what the end of an agent's answer asks for: only the person's requests use it

/** One of the forms in `list`, which has spaces between them. */
export const anyOf = (list: string): string => `(?:${list.trim().split(/\s+/u).join("|")})`;
/** `source` where no letter, digit or "_" is beside it. */
export const asWord = (source: string, flags = "iu"): RegExp =>
  new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:${source})(?![\p{L}\p{N}_])`, flags);

/** Made at the first use, so a hook bundle that reads no request leaves them out. */
const makeAskForms = () => {
  const CODE_WORD = "(?:codes?|c[oó]digos?)";

  /** What a program is made of. */
  const PROGRAM_PART =
    anyOf(`function functions component components class file files module method methods snippet
  test tests script scripts hook query button page route handler loop service controller reducer helper style styles css
  html sql typescript javascript python program repo repository source funci[oó]n funciones componente componentes
  clase archivo archivos m[oó]dulo m[eé]todo bot[oó]n p[aá]gina consulta programa fuente repositorio fun[cç][aã]o
  fun[cç][oõ]es classe arquivo arquivos bot[aã]o fonte`);
  /** A code that somebody gets or types, by its own words. */
  const LOGIN_CODE = asWord(
    String.raw`(?:verification|security|confirmation|authentication|auth|login|log-in|sign-in|one[- ]time|2fa|mfa|two-factor|sms|e?-?mail(?:ed)?|access|pairing|device|reset|recovery|backup|activation|invite|digits?) codes?|codes? (?:(?:that |which )?(?:you|we|i|they)(?:'ve| have| just)* (?:got|get|receive|received|see|sent|send|texted|e?-?mailed)|(?:that |which )?(?:was|is|were|just|has)(?: been| just)* (?:sent|arrived|came)|(?:from|on|in|by|via) (?:your |the |an? )?(?:app|phone|e?-?mail|sms|text|message|authenticator|browser|screen)(?! ${PROGRAM_PART})|(?:that |which )?(?:it |is |was )?(?:shown|shows|displayed|appears)|(?:did|do) you (?:get|see|receive|have))|c[oó]digos? (?:de (?:un |uso |\d+ |seis |quatro |cuatro )?(?:verifica\p{L}*|segur\p{L}*|acces\p{L}*|acess\p{L}*|confirma\p{L}*|autentica\p{L}*|login|sms|d[ií]gitos|[uú]nico|recupera\p{L}*|ativa\p{L}*|activa\p{L}*|inicio)|(?:que )?(?:(?:te|le|lhe|voc[eê]|me|se) )*(?:lleg|receb|recib|chegou|envia|enviou|envi[oóeé]|mand)\p{L}*|(?:do|da|del|por|no|en el|en tu|pelo) (?:tu |seu )?(?:sms|e-?mail|correo|celular|tel[eé]fono|telefone|app|mensaje|mensagem))`,
  );
  /** What a person types is a value, never a program. */
  const TYPED_CODE = asWord(
    String.raw`(?:enter|type|key in|tell me|read me|what(?:'s| is| was)(?! the code (?:supposed|meant|doing))|escribe|escriba|ingresa|ingrese|introduce|introduzca|dime|digite|digita|informe|insira|me diga|cu[aá]l es|qual [eé])(?: (?:in|me|aqu[ií]))? (?:the |your |that |el |tu |o |seu )?${CODE_WORD}`,
  );
  /** The code of a program: what stands beside it says of what. */
  const PROGRAM = asWord(
    String.raw`(?:source|program|example|sample|current|existing|failing|relevant|whole|full|${PROGRAM_PART}(?:'s)?) code|code (?:snippets?|blocks?|samples?|examples?|sections?|lines?)|(?:trecho|trozo|fragmento|bloque|bloco|parte|pedazo|peda[cç]o) (?:de|del|do) c[oó]digo|${CODE_WORD} (?:of|for|from|in|inside|behind|de|del|do|da|dos|das|en|em|no|na)(?: (?:the|your|that|this|el|la|tu|su|ese|esa|o|a|seu|sua|esse|essa))?(?: \p{L}+)? ${PROGRAM_PART}|c[oó]digo (?:fuente|fonte|completo|actual|atual)`,
  );
  const ANY_CODE = asWord(CODE_WORD);
  const HANDS = asWord(
    anyOf(`paste send share give show put post copy drop provide pega pegue pegas pegar p[eé]game copia copie env[ií]a
  env[ií]e env[ií]ame manda mande m[aá]ndame comparte pasa p[aá]same dame pon cola cole colar envie compartilhe passe need
  necesito preciso`),
  );
  const ASKS = new RegExp(
    String.raw`\?|(?<!\p{L})(?:send|enter|type|key in|paste|copy|copi[ae]|give|tell|share|provide|need|reply with|set|put|read me|env[ií][ae]|env[ií]ame|escrib[ae]|ingres[ae]|introdu(?:ce|zca)|p[aá]same|pega|pegue|p[eé]game|dime|dame|necesito|manda|mande|m[aá]ndame|comparte|informe|insira|digit[ea]|me diga|me passe|envie|cole|preciso)(?!\p{L})`,
    "iu",
  );
  /** Somewhere in the answer: then "the code" alone is one that arrived. */
  const ARRIVES = asWord(
    String.raw`(?:sms|text message|texted|inbox|e-?mails?|correo|phone|tel[eé]fono|telefone|celular|2fa|mfa|two-factor|authenticator|autenticador|verif\p{L}*|log(?:ged)? ?in|login|sign(?:ed)? ?in|device|browser|navegador|sesi[oó]n|sess[aã]o|one-time|oauth|\d-digit|d[ií]gitos)(?! (?:${PROGRAM_PART}|form|flow))`,
  );
  /** A machine made it, so no plain sentence is one. */
  const MADE_NAME = asWord(
    String.raw`(?:(?:api|access|private|secret|ssh|gpg|licen[cs]e|encryption|signing|auth|login|bearer|refresh)[ _-]?)?(?:keys?|tokens?)|otp|(?:access|auth|login|recovery)[ _-]codes?`,
    "giu",
  );
  return { LOGIN_CODE, TYPED_CODE, PROGRAM, ANY_CODE, HANDS, ASKS, ARRIVES, MADE_NAME };
};
let askForms: ReturnType<typeof makeAskForms> | undefined;

/**
 * What the end of an agent's answer asks for: a secret that a person `chosen`
 * (any words may be one), one that a machine `made`, or some `code`, which is a
 * program's as far as anyone can tell. Null when it asks for none of them.
 */
export const askedFor = (answer: string): "chosen" | "made" | "code" | null => {
  const forms = (askForms ??= makeAskForms());
  const end = answer.slice(-1500);
  const asked = new Set(
    end
      .split(/(?<=[.?!])\s+|\n+/u)
      .filter((sentence) => forms.ASKS.test(sentence))
      .map((sentence) => {
        if (talksOfSecret(sentence))
          return talksOfSecret(sentence.replace(forms.MADE_NAME, " ")) ? "chosen" : "made";
        if (forms.LOGIN_CODE.test(sentence)) return "made";
        if (forms.PROGRAM.test(sentence) || !forms.ANY_CODE.test(sentence)) return null;
        if (forms.TYPED_CODE.test(sentence)) return "made";
        if (!forms.HANDS.test(sentence)) return null;
        return forms.ARRIVES.test(end) ? "made" : "code";
      }),
  );
  return (["chosen", "made", "code"] as const).find((each) => asked.has(each)) ?? null;
};

/** Whether the end of an agent's answer asks for a password, a code, a key or a pin: then the reply may be one. */
export const asksForSecret = (answer: string): boolean => {
  const asked = askedFor(answer);
  return asked === "chosen" || asked === "made";
};
