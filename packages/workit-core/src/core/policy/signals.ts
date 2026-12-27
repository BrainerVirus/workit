// Risk signals (#1261): what the changed lines of one file do, told by tokens
// and not by the file's name. The review lane (lane.ts) reads them, and they
// only ever raise it: a miss leaves the lane as it was. Every signal names
// its file and line, so a later stage can point at the same evidence.
//
// Only added and removed lines count. Comments never do, a string counts only
// where a rule asks for one (SQL, a route, a header), and a line inside a
// function, class or route whose own name is about login or permissions counts
// as that (`if (tries > 5)` in `login()`). The lexer is deslop's
// (deslop/lex.ts): line based, no parser, so a construct it misreads can hide
// or add a signal, never lower a lane. A generated or minified file (see
// OVERSIZE) gets a plain scan of its changed lines and counts as `unread` too.
//
// Read: TypeScript, JavaScript, Python, Java, Kotlin, Go, SQL, YAML,
// Dockerfile, the scripts and bindings of HTML, Vue and Svelte, and the
// dependency names of package.json, go.mod, Cargo.toml, pyproject.toml and
// requirements files. Any other file is `unread`.
import { lexComments } from "../../deslop/lex";
import { scanSourceForMachines, type MachineFamily, type MachineHit } from "../../machine/scan";
import { changedLines } from "./line-diff";

type SignalKind = "auth" | "sql" | "exec" | "filesystem" | "crypto" | "ci" | "dependency";

export const SIGNAL_LABELS: Record<SignalKind, string> = {
  auth: "authentication or permission",
  sql: "SQL",
  exec: "process or code execution",
  filesystem: "filesystem deletion or path",
  crypto: "crypto or secret",
  ci: "CI or release",
  dependency: "new dependency",
};

export type RiskSignal = {
  kind: SignalKind;
  file: string;
  /** 1-based: in the new text for an added line, in the old text for a removed one. */
  line: number;
  side: "added" | "removed";
  /** The identifier or construct that fired; never the content of a string. */
  match: string;
};

export type SignalReading = {
  signals: RiskSignal[];
  /** Not a language this reads, or too large to lex: no signal says nothing about it. */
  unread: boolean;
};

type Language = "js" | "py" | "jvm" | "go" | "sql" | "yaml" | "docker" | "markup";

const LANGUAGES: Record<string, Language> = {
  ...Object.fromEntries(
    ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map((ext) => [ext, "js"]),
  ),
  py: "py",
  java: "jvm",
  kt: "jvm",
  kts: "jvm",
  go: "go",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  html: "markup",
  htm: "markup",
  vue: "markup",
  svelte: "markup",
};

const basename = (file: string): string => file.slice(file.lastIndexOf("/") + 1);

function languageOf(file: string): Language | null {
  const name = basename(file).toLowerCase();
  if (/^(?:dockerfile|containerfile)(?:\.|$)|\.dockerfile$/u.test(name)) return "docker";
  return LANGUAGES[name.slice(name.lastIndexOf(".") + 1)] ?? null;
}

/** One side of a file, by 0-based line: `code` with string bodies blanked, `text` with them kept. */
type View = { raw: string[]; code: string[]; text: string[] };

function viewOf(name: string, source: string): View {
  const raw = source.split("\n");
  const lexed = lexComments(name, source);
  if (!lexed) return { raw, code: raw, text: raw };
  const text = [...raw];
  const opener = /\.(?:py|ya?ml)$|^Dockerfile$/iu.test(name) ? 1 : 2;
  for (const comment of lexed.comments.toReversed()) {
    const first = comment.line - 1;
    const last = comment.endLine - 1;
    if (!comment.block) {
      const length = opener + comment.text.length + (comment.doc ? 1 : 0);
      text[first] = text[first].slice(0, -length);
      continue;
    }
    const start = text[first].lastIndexOf("/*");
    const close = text[last].indexOf("*/", first === last ? start + 2 : 0);
    const tail = close < 0 ? "" : text[last].slice(close + 2);
    for (let line = first; line <= last; line += 1) text[line] = "";
    text[first] = (raw[first] ?? "").slice(0, Math.max(0, start));
    text[last] += tail;
  }
  return { raw, code: raw.map((_, index) => lexed.code[index + 1] ?? ""), text };
}

/** A `.vue`, `.svelte` or HTML file's script lines, every other line blank. */
function scriptOnly(source: string): string {
  let inside = false;
  return source
    .split("\n")
    .map((line) => {
      const opens = /<script\b[^>]*>/iu.exec(line);
      const closes = line.search(/<\/script/iu);
      if (!inside && !opens) return "";
      const from = !inside && opens ? opens.index + opens[0].length : 0;
      inside = closes < 0;
      return line.slice(from, closes < 0 ? undefined : closes);
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Rules

/** The words of an identifier: `requireAccessToken` and `require_access_token` read alike. */
const wordsOf = (identifier: string): string =>
  ` ${identifier
    .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/[_$]+/gu, " ")
    .trim()
    .toLowerCase()} `;

const AUTH_WORDS =
  / (?:auth|authn|authz|oauth2?|oidc|saml|sso|login|logout|logon|signin|signout|passwords?|passwd|passphrase|permissions?|permit all|deny all|(?:un)?authori[sz](?:e[ds]?|ation|er)|(?:un)?authenticat(?:e[ds]?|ion|or)|jwt|csrf|xsrf|cors|credentials?|impersonat(?:e|ion)|rbac|acl|privileges?|totp|mfa|bearer|sign (?:in|out)|log (?:in|out)|(?:access|refresh|auth|session|id) token|session cookie|set cookie|is admin|(?:has|have|require|check|user) roles?|roles allowed) /u;
const SECRET_WORDS =
  /(?<! (?:not|non|no)) (?:secrets?|(?:api|private|signing|encryption|secret) ?keys?|apikey|keystore|hmac|bcrypt|argon2|pbkdf2|scrypt|cipher|decipher) /u;

type Rule = {
  kind: SignalKind;
  /** Which view the pattern reads; `text` keeps string bodies. */
  in: "code" | "text";
  pattern: RegExp;
  /** Shown instead of the matched text (a rule that reads strings always has one). */
  label?: string;
};

const ROUTE =
  /["'`][^"'`\s]*\/(?:log-?in|log-?out|sign-?in|sign-?out|oauth2?|sso|passwords?|token|2fa|mfa)(?=["'`/?:])/iu;

const SQL_STATEMENT =
  /\b(?:SELECT\b.+\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\s+TABLE|(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|USER|ROLE|DATABASE|SCHEMA|TRIGGER|POLICY)|GRANT\s+.+\bTO|REVOKE\s+.+\bFROM)\b|["'`]\s*(?:select\s.+\sfrom\s|insert\s+into\s|update\s+\S+\s+set\s|delete\s+from\s)|^\s*["'`(]*\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE)(?:\s|$)/u;

const COMMON: Rule[] = [
  { kind: "auth", in: "text", pattern: ROUTE, label: "a login or token route" },
  {
    kind: "auth",
    in: "text",
    pattern:
      /["'`](?:Authori[sz]ation|Set-Cookie|WWW-Authenticate|Access-Control-Allow-[\w-]+)["'`]/iu,
    label: "an authentication or CORS header",
  },
  {
    kind: "auth",
    in: "code",
    pattern: /\b(?:user|account|member|principal|claims)\??\.roles?\b/iu,
  },
  {
    kind: "crypto",
    in: "text",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_\w{30,}|\bglpat-[\w-]{20,}/u,
    label: "a key literal",
  },
  {
    kind: "crypto",
    in: "text",
    pattern: /\bNODE_TLS_REJECT_UNAUTHORIZED\b/u,
    label: "NODE_TLS_REJECT_UNAUTHORIZED",
  },
  { kind: "filesystem", in: "text", pattern: /\brm\s+-[a-z]*[rf]/u, label: "rm -rf" },
];

const RULES: Record<Exclude<Language, "sql" | "docker" | "markup">, Rule[]> = {
  js: [
    ...COMMON,
    {
      kind: "exec",
      in: "code",
      pattern:
        /(?<![\w$.])(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|execa|eval)\s*\(|\b(?:child_process|cp|Bun|Deno)\.(?:exec\w*|spawn\w*|fork|run|\$)|\bnew\s+(?:Function|Deno\.Command)\b|\bshell\s*:\s*(?!false\b)[\w"']|\bvm\.run\w*/u,
    },
    {
      kind: "exec",
      in: "text",
      pattern: /["'](?:node:)?child_process["']/u,
      label: "child_process",
    },
    {
      kind: "exec",
      in: "code",
      pattern:
        /\b(?:innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|bypassSecurityTrust\w+)\b|\bdocument\.write\b/u,
    },
    {
      kind: "sql",
      in: "code",
      pattern:
        /\$(?:query|execute)Raw\w*|\b(?:knex|sequelize|db|Prisma)\.(?:raw|exec|query|prepare)\b/u,
    },
    {
      kind: "filesystem",
      in: "code",
      pattern:
        /\b(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rimraf|chmod|chmodSync|chown|chownSync|symlink|symlinkSync)\s*\(/u,
    },
    {
      kind: "filesystem",
      in: "code",
      pattern:
        /\b(?:join|resolve|readFile|readFileSync|writeFile|writeFileSync|createReadStream|sendFile)\s*\([^)]*\b(?:req|request|params|query|body)\b/u,
    },
    {
      kind: "crypto",
      in: "code",
      pattern:
        /\b(?:create(?:Hash|Hmac|Cipher|Decipher|Sign|Verify)(?:iv)?|timingSafeEqual|generateKeyPair\w*|randomBytes|rejectUnauthorized)\b|\bcrypto\.subtle\b/u,
    },
  ],
  py: [
    ...COMMON,
    {
      kind: "exec",
      in: "code",
      pattern:
        /\bsubprocess\b|\bos\.(?:system|popen|exec\w*|spawn\w*)\b|(?<![\w.])(?:eval|exec)\s*\(|\bshell\s*=\s*True\b|\bpickle\.loads?\b|\byaml\.(?:unsafe_)?load\s*\(/u,
    },
    {
      kind: "sql",
      in: "code",
      pattern: /\.(?:execute|executemany|executescript)\s*\(|\.(?:raw|extra)\s*\(/u,
    },
    {
      kind: "filesystem",
      in: "code",
      pattern:
        /\bos\.(?:remove|unlink|rmdir|removedirs|chmod|chown|symlink)\b|\bshutil\.(?:rmtree|move)\b|\.unlink\s*\(|\bextractall\s*\(|\b(?:join|open|Path)\s*\([^)]*\brequest\b/u,
    },
    {
      kind: "crypto",
      in: "code",
      pattern:
        /\b(?:hashlib|cryptography|Fernet|_create_unverified_context|CERT_NONE)\b|\bverify\s*=\s*False\b/u,
    },
  ],
  jvm: [
    ...COMMON,
    {
      kind: "exec",
      in: "code",
      pattern:
        /\bgetRuntime\s*\(|\bProcessBuilder\b|\bObjectInputStream\b|\bScriptEngine\w*\b|\.readObject\s*\(/u,
    },
    {
      kind: "sql",
      in: "code",
      pattern:
        /\b(?:createNativeQuery|createSQLQuery|createStatement|prepareStatement|executeQuery|executeUpdate|\w*[jJ]dbcTemplate)\b/u,
    },
    {
      kind: "filesystem",
      in: "code",
      pattern:
        /\bFiles\.(?:delete\w*|move|setPosix\w*|createSymbolicLink)\b|\bFileUtils\.\w*[dD]elete\w*|\.deleteOnExit\s*\(|\bZipInputStream\b|\b(?:new\s+File|Paths\.get|Path\.of)\s*\([^)]*\b(?:request|params|body)\b/u,
    },
    {
      kind: "crypto",
      in: "code",
      pattern:
        /\b(?:MessageDigest|SecretKeySpec|KeyGenerator|SecureRandom|TrustManager|X509TrustManager|HostnameVerifier|NoopHostnameVerifier)\b|\bCipher\.getInstance\b/u,
    },
  ],
  go: [
    ...COMMON,
    { kind: "exec", in: "code", pattern: /\bexec\.Command\w*|\bsyscall\.(?:Exec|ForkExec)\b/u },
    { kind: "exec", in: "text", pattern: /"os\/exec"/u, label: "os/exec" },
    {
      kind: "sql",
      in: "code",
      pattern:
        /\b(?:db|DB|tx|conn|stmt|pool)\.(?:Query|QueryRow|Exec|Prepare|Raw)(?:x|Context)?\s*\(/u,
    },
    {
      kind: "filesystem",
      in: "code",
      pattern:
        /\bos\.(?:Remove|RemoveAll|Chmod|Chown|Symlink)\b|\bfilepath\.Join\s*\([^)]*\b(?:r|req|request)\./u,
    },
    { kind: "crypto", in: "code", pattern: /\bInsecureSkipVerify\b/u },
    {
      kind: "crypto",
      in: "text",
      pattern: /"crypto\/\w+"|"golang\.org\/x\/crypto/u,
      label: "crypto",
    },
  ],
  yaml: [
    COMMON[3],
    COMMON[5],
    {
      kind: "auth",
      in: "code",
      pattern:
        /\b(?:privileged|allowPrivilegeEscalation|hostNetwork|hostPID)\s*:\s*true\b|\b(?:hostPath|securityContext|serviceAccount\w*|runAsUser)\s*:|\bkind\s*:\s*(?:Cluster)?Role(?:Binding)?\b/u,
    },
  ],
};

const MARKUP_RULES: Rule[] = [
  {
    kind: "exec",
    in: "text",
    pattern:
      /<(?:script|iframe|object|embed)\b|\[?innerHTML\]?\s*=|\bv-html\b|\{@html\b|\son\w+\s*=/iu,
    label: "an embedded script or raw HTML",
  },
];

/** Files that define what CI, a container or a release runs: any changed instruction counts. */
const CI_FILE =
  /^\.github\/(?:workflows|actions)\/|(?:^|\/)(?:\.gitlab-ci\.ya?ml|action\.ya?ml|azure-pipelines\.ya?ml|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml)$|^\.circleci\//u;

const SQL_ACCESS =
  /\b(?:GRANT|REVOKE|(?:CREATE|ALTER|DROP)\s+(?:USER|ROLE|POLICY)|ROW\s+LEVEL\s+SECURITY)\b/iu;

// ---------------------------------------------------------------------------
// The declaration around a line

const NOT_A_NAME = new Set(
  "if for while switch catch with synchronized return function super do else try".split(" "),
);

/** The name a block header declares (`function login(`, `const login = () =>`), or null. */
function declaredName(header: string): string | null {
  const bare = header.replace(/@[\w.]+(?:\s*\([^()]*\))?/gu, " ");
  const keyword =
    /\b(?:function\s*\*?|class|interface|object|fun|func|struct)\s+(?:\([^)]*\)\s*)?([\w$]+)/u.exec(
      bare,
    );
  if (keyword) return keyword[1];
  if (/=>\s*$/u.test(bare))
    return (
      (
        /\b(?:const|let|var)\s+([\w$]+)/u.exec(bare) ??
        /^\s*(?:\w+\s+)*([\w$]+)\s*[:=][^=>]/u.exec(bare)
      )?.[1] ?? null
    );
  const called = /([\w$]+)\s*(?:<[^()]*>)?\s*\(/u.exec(bare)?.[1];
  return called && !NOT_A_NAME.has(called) ? called : null;
}

const aboutAuth = (name: string | null): boolean => name !== null && AUTH_WORDS.test(wordsOf(name));

/** Per 0-based line, the enclosing function, class or route that is about login or permissions. */
function authScopes(view: View, indented: boolean): (string | null)[] {
  return indented ? indentScopes(view.code) : braceScopes(view);
}

function indentScopes(code: readonly string[]): (string | null)[] {
  const stack: { indent: number; scope: string | null }[] = [];
  let open = 0;
  return code.map((line) => {
    if (line.trim() && open === 0) {
      const indent = line.search(/\S/u);
      while (stack.length && indent <= (stack.at(-1)?.indent ?? 0)) stack.pop();
      const name = /^\s*(?:async\s+)?(?:def|class)\s+(\w+)/u.exec(line)?.[1];
      if (name)
        stack.push({ indent, scope: stack.at(-1)?.scope ?? (aboutAuth(name) ? name : null) });
    }
    for (const char of line) {
      if ("([{".includes(char)) open += 1;
      else if (")]}".includes(char)) open = Math.max(0, open - 1);
    }
    return stack.at(-1)?.scope ?? null;
  });
}

/** A block header this long is data (an array of objects) and declares nothing. */
const MAX_HEADER = 500;

function braceScopes(view: View): (string | null)[] {
  type Block = { scope: string | null; header: string; from: number; parens: number };
  const stack: Block[] = [];
  let header = "";
  let from = 0;
  /** Parentheses the header has open. */
  let parens = 0;
  const reset = (block?: Block): void => {
    header = block?.header ?? "";
    parens = block?.parens ?? 0;
    from = block?.from ?? from;
  };
  return view.code.map((line, index) => {
    let scope = stack.at(-1)?.scope ?? null;
    for (const char of line) {
      if (char === "{") {
        const outer = stack.at(-1)?.scope ?? null;
        const skip = outer !== null || header.length >= MAX_HEADER;
        const name = skip ? null : declaredName(header);
        const route =
          !skip &&
          /(?:=>|\bfunction\b[^{]*)\s*$/u.test(header) &&
          ROUTE.test(view.text.slice(from, index + 1).join("\n"));
        stack.push({
          scope: outer ?? (aboutAuth(name) ? name : route ? "a login or token route" : null),
          header,
          from,
          parens,
        });
        scope ??= stack.at(-1)?.scope ?? null;
        reset();
      } else if (char === "}") {
        const closed = stack.pop();
        // `login({ user }) {`: the braces sat inside the header's parentheses.
        reset(closed && closed.parens > 0 ? closed : undefined);
      } else if (char === ";") reset();
      else {
        if (char === "(") parens += 1;
        if (char === ")") parens -= 1;
        if (!header.trim()) from = index;
        if (header.length < MAX_HEADER) header += char;
      }
    }
    if (header.length < MAX_HEADER) header += " ";
    return scope;
  });
}

// ---------------------------------------------------------------------------
// Reading one side

type Hit = { kind: SignalKind; match: string };

const clean = (match: string): string =>
  match
    .replace(/\s*\($/u, "")
    .replace(/\s+/gu, " ")
    .trim();

function ruleHits(rules: readonly Rule[], code: string, text: string): Hit[] {
  return rules.flatMap((rule) => {
    const match = rule.pattern.exec(rule.in === "code" ? code : text);
    return match ? [{ kind: rule.kind, match: rule.label ?? clean(match[0]) }] : [];
  });
}

function wordHits(code: string): Hit[] {
  const hits: Hit[] = [];
  for (const [identifier] of code.matchAll(/[A-Za-z_$][\w$]*/gu)) {
    const words = wordsOf(identifier);
    if (AUTH_WORDS.test(words)) hits.push({ kind: "auth", match: identifier });
    else if (SECRET_WORDS.test(words)) hits.push({ kind: "crypto", match: identifier });
  }
  return hits;
}

/** How far above a changed line of a multi-line string its SQL verb is looked for. */
const SQL_REACH = 40;

/** Whether 0-based `line` is in a string that holds SQL, one opened on an earlier line included. */
function inSql(view: View, line: number, seen: Map<number, boolean>): boolean {
  if (view.text[line].trim() === view.code[line].trim()) return false;
  for (let at = line; at >= Math.max(0, line - SQL_REACH); at -= 1) {
    if (at < line && /[;{}]\s*$/u.test(view.code[at])) return false;
    const holds =
      seen.get(at) ?? (view.text[at] !== view.code[at] && SQL_STATEMENT.test(view.text[at]));
    seen.set(at, holds);
    if (holds) return true;
  }
  return false;
}

type Reader = (line: number) => Hit[];

function readerFor(file: string, language: Language, view: View): Reader {
  const ci = CI_FILE.test(file);
  if (language === "docker")
    return (line) =>
      view.code[line].trim() ? [{ kind: "ci", match: "a container image step" }] : [];
  if (language === "sql")
    return (line) => {
      if (!view.text[line].trim()) return [];
      const access = SQL_ACCESS.exec(view.text[line]);
      return [
        ...(access ? [{ kind: "auth" as const, match: clean(access[0]).toUpperCase() }] : []),
        { kind: "sql", match: "an SQL statement" },
      ];
    };
  if (language === "markup") return (line) => ruleHits(MARKUP_RULES, "", view.text[line]);
  const scopes = language === "yaml" ? null : authScopes(view, language === "py");
  const sqlLines = new Map<number, boolean>();
  return (line) => {
    const code = view.code[line];
    const text = view.text[line];
    if (!text.trim() && !code.trim()) return [];
    const scope = /\w|["'`]/u.test(text) ? scopes?.[line] : null;
    return [
      ...(ci ? [{ kind: "ci" as const, match: "a pipeline definition" }] : []),
      ...wordHits(code),
      ...ruleHits(RULES[language], code, text),
      ...(language !== "yaml" && inSql(view, line, sqlLines)
        ? [{ kind: "sql" as const, match: "an SQL string" }]
        : []),
      ...(scope ? [{ kind: "auth" as const, match: `inside ${scope}` }] : []),
    ];
  };
}

/** The lines two sides are compared by: indentation matters only where it is syntax. */
const comparable = (view: View, language: Language): string[] =>
  view.raw.map((line) => (language === "py" || language === "yaml" ? line.trimEnd() : line.trim()));

function codeSignals(
  file: string,
  language: Language,
  before: string,
  after: string,
): RiskSignal[] {
  const name = language === "docker" ? "Dockerfile" : basename(file);
  const old = viewOf(name, before);
  const now = viewOf(name, after);
  const changed = changedLines(comparable(old, language), comparable(now, language));
  const sides = [
    { side: "added" as const, view: now, lines: changed.added },
    { side: "removed" as const, view: old, lines: changed.removed },
  ];
  return sides.flatMap(({ side, view, lines }) => {
    if (!lines.length) return [];
    const read = readerFor(file, language, view);
    return lines.flatMap((line) => {
      const seen = new Set<SignalKind>();
      return read(line - 1).flatMap(({ kind, match }) => {
        if (seen.has(kind)) return [];
        seen.add(kind);
        return [{ kind, file, line, side, match }];
      });
    });
  });
}

// ---------------------------------------------------------------------------
// New dependencies

const MANIFEST =
  /^(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements[\w.-]*\.txt)$/u;
const NPM_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** Each dependency of a manifest as `name` to its source; null when it cannot be read. */
function dependenciesOf(name: string, text: string): Map<string, string> | null {
  const out = new Map<string, string>();
  if (name === "package.json") {
    let manifest: unknown;
    try {
      manifest = text.trim() ? JSON.parse(text) : {};
    } catch {
      return null;
    }
    for (const field of NPM_FIELDS) {
      const listed = (manifest as Record<string, unknown> | null)?.[field];
      for (const [dependency, spec] of Object.entries(listed ?? {})) {
        const source = String(spec);
        // A registry range is one source whatever its version; anything else is its own.
        if (!source.startsWith("workspace:"))
          out.set(dependency, /[:/]/u.test(source) ? source : "registry");
      }
    }
    return out;
  }
  let table = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(name === "go.mod" ? /\/\/.*$/u : /(?:^|\s)#.*$/u, "").trim();
    if (name === "go.mod") {
      const found = /^(?:require\s+)?([\w.-]+\.[\w.-]+\/\S+)\s+v\d/u.exec(line);
      if (found) out.set(found[1], "registry");
      const replaced = /^(?:replace\s+)?(\S+)(?:\s+v\S+)?\s+=>\s+(\S+)/u.exec(line);
      if (replaced) out.set(replaced[1], replaced[2]);
    } else if (name.endsWith(".toml")) {
      const header = /^\[+([^\]]+)\]+$/u.exec(line);
      if (header) table = header[1];
      const listed = /dependenc/u.test(table);
      const keyed = listed ? /^"?([\w.-]+)"?\s*=\s*["{]/u.exec(line) : null;
      if (keyed) out.set(keyed[1], /\b(?:git|path|url)\s*=/u.test(line) ? line : "registry");
      else if (listed || table === "project")
        for (const [, quoted] of line.matchAll(
          /["']([A-Za-z][\w.-]*)\s*(?:\[[^\]]*\])?\s*(?=[<>=~!;@"'])/gu,
        ))
          if (listed || /^(?:dependencies\s*=|["'])/u.test(line)) out.set(quoted, "registry");
    } else {
      const found = /^([A-Za-z][\w.-]*)/u.exec(line);
      if (found) out.set(found[1], /@|:\/\//u.test(line) ? line : "registry");
      else if (/^(?:-e|--editable|git\+|https?:)/u.test(line)) out.set(line, line);
    }
  }
  return out;
}

function dependencySignals(file: string, before: string, after: string): RiskSignal[] | null {
  const old = dependenciesOf(basename(file), before);
  const now = dependenciesOf(basename(file), after);
  if (!old || !now) return null;
  const lines = after.split("\n");
  return [...now]
    .filter(([dependency, source]) => old.get(dependency) !== source)
    .map(([dependency]) => ({
      kind: "dependency" as const,
      file,
      line:
        Math.max(
          0,
          lines.findLastIndex((line) => line.includes(dependency)),
        ) + 1,
      side: "added" as const,
      match: dependency,
    }));
}

/** Past either bound a file is generated or minified: lexing it costs seconds and says little. */
const OVERSIZE = { characters: 512 * 1024, line: 4000 };

const oversize = (text: string): boolean =>
  text.length > OVERSIZE.characters || text.split("\n").some((line) => line.length > OVERSIZE.line);

/** The plain scan reads a long line in pieces, each repeating the end of the one before. */
const PIECE = 2000;
const OVERLAP = 100;

/** The word and pattern rules over the changed lines as written, comments and strings included. */
function plainSignals(
  file: string,
  language: Language,
  before: string,
  after: string,
): RiskSignal[] {
  const old = before.split("\n");
  const now = after.split("\n");
  const changed = changedLines(old, now);
  /** A piece is read as a file of one line. */
  const read = (piece: string): Hit[] => {
    const view = { raw: [piece], code: [piece], text: [piece] };
    return [
      ...readerFor(file, language, view)(0),
      ...(language === "markup" ? readerFor(file, "js", view)(0) : []),
      ...(SQL_STATEMENT.test(piece) ? [{ kind: "sql" as const, match: "an SQL string" }] : []),
    ];
  };
  return [
    ...changed.added.map((line) => ({ side: "added" as const, line, text: now[line - 1] })),
    ...changed.removed.map((line) => ({ side: "removed" as const, line, text: old[line - 1] })),
  ].flatMap(({ side, line, text }) => {
    const found = new Map<SignalKind, string>();
    for (let at = 0; at < text.length; at += PIECE - OVERLAP)
      for (const { kind, match } of read(text.slice(at, at + PIECE)))
        if (!found.has(kind)) found.set(kind, match);
    return [...found].map(([kind, match]) => ({ kind, file, line, side, match }));
  });
}

/**
 * The risk signals of `file` changed from `before` to `after` (an empty text
 * for a file that did not exist or is gone).
 */
export function riskSignals(file: string, before: string, after: string): SignalReading {
  const large = oversize(before) || oversize(after);
  if (MANIFEST.test(basename(file))) {
    // JSON.parse is safe at any size; the line patterns are not.
    if (large && !file.endsWith(".json")) return { signals: [], unread: true };
    const signals = dependencySignals(file, before, after);
    return { signals: signals ?? [], unread: signals === null };
  }
  const language = languageOf(file);
  if (!language) return { signals: [], unread: true };
  if (large) return { signals: plainSignals(file, language, before, after), unread: true };
  const signals = codeSignals(file, language, before, after);
  if (language === "markup")
    signals.push(
      ...codeSignals("inline.ts", "js", scriptOnly(before), scriptOnly(after)).map((signal) => ({
        ...signal,
        file,
      })),
    );
  return { signals, unread: false };
}

export type ConcurrencyDiffReading = {
  score: number;
  families: MachineFamily[];
  hits: MachineHit[];
  unread: boolean;
};

/**
 * Concurrency and state-machine signals on the added/changed lines of `file`
 * (using deslop/lex.ts so comments never fire). Returns score 0 when no lines
 * were added or no family triggered.
 */
export function concurrencyDiffSignals(
  file: string,
  before: string,
  after: string,
): ConcurrencyDiffReading {
  const language = languageOf(file);
  if (!language || language === "sql" || language === "yaml" || language === "docker")
    return { score: 0, families: [], hits: [], unread: true };
  if (oversize(before) || oversize(after))
    return { score: 0, families: [], hits: [], unread: true };
  const name = basename(file);
  const old = viewOf(name, before);
  const now = viewOf(name, after);
  const changed = changedLines(comparable(old, language), comparable(now, language));
  if (changed.added.length === 0) return { score: 0, families: [], hits: [], unread: false };
  const addedLines = new Set(changed.added);
  const scan = scanSourceForMachines(file, after, addedLines);
  return { score: scan.score, families: scan.families, hits: scan.hits, unread: false };
}
