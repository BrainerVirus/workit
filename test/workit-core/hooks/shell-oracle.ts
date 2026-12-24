// Test-only oracles for the hook shell tokenizer (#1235): tree-sitter's bash and
// PowerShell grammars, and the real shells where they are installed. Nothing here
// may reach a hook bundle; bundle.test.ts and the guard in shell-oracle.test.ts
// keep tree-sitter out of packages/*.
//
// A reading is what a parser says a command runs: one line per simple command
// (name and arguments after unquoting, output redirect targets, `<` inputs,
// whether a substitution runs with it), sorted, so two parsers that walk the
// tree in a different order still compare equal.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Language, type Node, Parser } from "web-tree-sitter";
import { segmentsOf, type ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";

const ROOT = path.resolve(import.meta.dir, "../../..");
const modulePath = (file: string) => path.join(ROOT, "node_modules", file);

type Command = {
  name: string;
  args: string[];
  redirects: string[];
  inputs: string[];
  sub: boolean;
};

const line = (command: Command): string =>
  [
    JSON.stringify([command.name, ...command.args]),
    command.redirects.length ? `>${JSON.stringify(command.redirects)}` : "",
    command.inputs.length ? `<${JSON.stringify(command.inputs)}` : "",
    command.sub ? "$()" : "",
  ]
    .filter(Boolean)
    .join(" ");

/** A reading: its commands' lines, sorted; `argv` holds each command's name and arguments. */
export type Reading = { lines: string[]; argv: string[] };

const reading = (commands: Command[]): Reading => ({
  lines: commands.map(line).toSorted(),
  argv: commands.map((command) => JSON.stringify([command.name, ...command.args])).toSorted(),
});

/** A PowerShell number literal, alone or with member access: a statement it leads is an expression (`1 | % { … }`; `1.0.0` is `(1.0).0`, no command: pwsh 7.4/7.5, #1237 CI). `2x`, `30m` are command names. */
const POWERSHELL_NUMBER =
  /^(?:0x[0-9a-f]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?)(?:[ludn]|kb|mb|gb|tb|pb)?(?:\.\w+)*$/i;

const POSIX_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * segmentsOf's reading. Leading posix assignments (as written) are not the
 * command; a PowerShell statement led by a value is an expression, not a
 * command. PowerShell `$( … )` comes back as groups, not subs, so `sub` is
 * posix only. Null when segmentsOf gives up (unanalyzable).
 */
export const segmentsReading = (command: string, dialect: ShellDialect): Reading | null => {
  const commands: Command[] = [];
  const walk = (text: string, depth: number): boolean => {
    for (const segment of segmentsOf(text, dialect, { spans: true })) {
      if (segment.unanalyzable) return false;
      if (segment.group) continue;
      const words = [...segment.words];
      // Each word as written: `A"B"=x` is a command word to bash, not an assignment.
      const spans = [...(segment.spans ?? [])];
      if (dialect === "posix")
        while (words.length && POSIX_ASSIGNMENT.test(text.slice(...spans[0]))) {
          words.shift();
          spans.shift();
        }
      if (dialect === "powershell") {
        // `$x = git push` runs `git push`; a statement led by a value (`$x`, `'s'`, `@(…)`, a number) is an expression.
        if (words[0]?.startsWith("$") && /^[-+*/%?]?=$/.test(words[1] ?? "")) {
          words.splice(0, 2);
          spans.splice(0, 2);
        }
        if (words.length && /^[$'"@[]/.test(text.slice(...spans[0]))) continue;
        if (words.length && POWERSHELL_NUMBER.test(text.slice(...spans[0]))) continue;
      }
      if (words.length)
        commands.push({
          name: words[0],
          args: words.slice(1),
          redirects: segment.redirects,
          inputs: segment.inputs ?? [],
          sub: dialect === "posix" && (segment.subs?.length ?? 0) > 0,
        });
      for (const sub of segment.subs ?? []) if (depth < 8 && !walk(sub, depth + 1)) return false;
    }
    return true;
  };
  return walk(command, 0) ? reading(commands) : null;
};

// Unquoted brace characters while a word is built, told apart from quoted ones.
const OPEN = "\uE000";
const COMMA = "\uE001";
const CLOSE = "\uE002";
const plain = (word: string) =>
  word.replaceAll(OPEN, "{").replaceAll(COMMA, ",").replaceAll(CLOSE, "}");

/** Bash brace expansion, left to right, no sequences; unquoted empty results drop. */
const expandBraces = (word: string): string[] => {
  for (let start = 0; start < word.length; start++) {
    if (word[start] !== OPEN) continue;
    let depth = 0;
    let end = start;
    const commas: number[] = [];
    for (; end < word.length; end++) {
      if (word[end] === OPEN) depth++;
      else if (word[end] === CLOSE && --depth === 0) break;
      else if (word[end] === COMMA && depth === 1) commas.push(end);
    }
    if (end >= word.length || !commas.length) continue;
    const parts: string[] = [];
    let from = start + 1;
    for (const comma of [...commas, end]) {
      parts.push(word.slice(from, comma));
      from = comma + 1;
    }
    return parts.flatMap((part) => expandBraces(word.slice(0, start) + part + word.slice(end + 1)));
  }
  const text = plain(word);
  return text ? [text] : [];
};

const C_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  v: "\v",
};

/** The body of `$'…'`, its C escapes decoded. */
const ansiC = (body: string): string =>
  body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/gs, (_, escape: string) => {
    if (escape[0] === "x" && escape.length > 1)
      return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    if (/^[0-7]/.test(escape)) return String.fromCharCode(Number.parseInt(escape, 8));
    return C_ESCAPES[escape] ?? escape;
  });

const hasDescendant = (node: Node, types: Set<string>): boolean =>
  types.has(node.type) || node.children.some((child) => hasDescendant(child, types));

/** A tree-sitter-bash word node's text after quote removal, with brace markers. */
const posixWord = (node: Node): string => {
  switch (node.type) {
    case "word": {
      let text = "";
      for (let index = 0; index < node.text.length; index++) {
        const char = node.text[index];
        if (char === "\\") {
          const next = node.text[++index] ?? "";
          if (next !== "\n") text += next;
        } else
          text += ({ "{": OPEN, ",": COMMA, "}": CLOSE } as Record<string, string>)[char] ?? char;
      }
      return text;
    }
    case "raw_string":
      return node.text.slice(1, -1);
    case "string":
    case "translated_string":
      return node.text
        .slice(node.type === "string" ? 1 : 2, -1)
        .replace(/\\\n/g, "")
        .replace(/\\(["\\$`])/g, "$1");
    case "ansi_c_string":
      return ansiC(node.text.slice(2, -1));
    case "concatenation":
    case "command_name":
      return node.children.map(posixWord).join("");
    case "variable_assignment": {
      const value = node.childForFieldName("value");
      const name = node.text.slice(0, node.text.indexOf("=") + 1);
      return name + (value ? posixWord(value) : "");
    }
    default:
      return node.text;
  }
};

const posixWords = (node: Node): string[] => expandBraces(posixWord(node));

const POSIX_COMMANDS = new Set(["command", "declaration_command", "unset_command"]);
const SUBSTITUTIONS = new Set(["command_substitution", "process_substitution"]);
const OUTPUT_OPERATORS = new Set([">", ">>", "&>", "&>>", ">|", ">&", "<>"]);

/**
 * tree-sitter-bash's reading. `export`/`declare`/`unset` are their own node
 * kinds here, read as commands. A known grammar quirk is undone: words after a
 * redirect target (`cmd >out a b`) parse as more destinations, and are
 * arguments to bash.
 */
const posixCommands = (root: Node): Command[] => {
  const commands: Command[] = [];
  // tree-sitter-bash hangs a redirect after `a && b` or `a | b` on the whole list or
  // pipeline; bash gives it to the last simple command.
  const owned = new Map<number, Node[]>();
  for (const statement of root.descendantsOfType("redirected_statement")) {
    let body = statement.childForFieldName("body");
    while (body && (body.type === "list" || body.type === "pipeline")) body = body.lastNamedChild;
    if (body && POSIX_COMMANDS.has(body.type))
      owned.set(body.id, [
        ...(owned.get(body.id) ?? []),
        ...statement.childrenForFieldName("redirect"),
      ]);
  }
  const visit = (node: Node) => {
    if (POSIX_COMMANDS.has(node.type)) {
      const named = node.type === "command";
      const name = named ? node.childForFieldName("name") : node.child(0);
      if (name) {
        const args = (
          named
            ? node.childrenForFieldName("argument")
            : node.children.slice(1).filter((child) => child.type !== "comment")
        ).flatMap(posixWords);
        const redirects: string[] = [];
        const inputs: string[] = [];
        const attached = owned.get(node.id) ?? [];
        for (const redirect of attached) {
          if (redirect.type !== "file_redirect") continue;
          const [target, ...rest] = redirect.childrenForFieldName("destination");
          args.push(...rest.flatMap(posixWords));
          const operator = redirect.children.find((child) => /^[<>&]/.test(child.type))?.type;
          if (!target || !operator) continue;
          const text = posixWords(target).join(" ");
          if (operator === "<") inputs.push(text);
          else if (OUTPUT_OPERATORS.has(operator)) {
            const duplicate = operator === ">&" && /^(?:\d+-?|-)$/.test(text);
            if (!duplicate) redirects.push(text);
          }
        }
        const sub =
          hasDescendant(node, SUBSTITUTIONS) ||
          attached.some((redirect) => hasDescendant(redirect, SUBSTITUTIONS));
        commands.push({ name: posixWords(name).join(" "), args, redirects, inputs, sub });
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return commands;
};

/** A tree-sitter-powershell argument's value, or null for a script block (its commands run apart). */
const powershellWord = (node: Node): string | null => {
  let at = node;
  while (
    at.childCount === 1 &&
    ["array_literal_expression", "unary_expression", "string_literal"].includes(at.type)
  )
    at = at.child(0)!;
  switch (at.type) {
    case "script_block_expression":
      return null;
    case "expandable_string_literal":
      return at.text.slice(1, -1).replace(/`(.)/g, "$1");
    case "verbatim_string_characters":
      return at.text.slice(1, -1).replaceAll("''", "'");
    case "generic_token":
      return at.text.replace(/`(.)/g, "$1");
    default:
      return at.text;
  }
};

/** tree-sitter-powershell's reading: commands with a plain name (not `& { … }` or `& $x`). */
const powershellCommands = (root: Node): Command[] => {
  const commands: Command[] = [];
  const visit = (node: Node) => {
    const name = node.type === "command" ? node.childForFieldName("command_name") : null;
    if (name?.type === "command_name") {
      const args: string[] = [];
      const redirects: string[] = [];
      for (const element of node.childForFieldName("command_elements")?.children ?? []) {
        if (element.type === "command_argument_sep" || element.type === "comment") continue;
        if (element.type === "redirection") {
          const file = element.children.find((child) => child.type === "redirected_file_name");
          if (file) redirects.push(file.text.trim());
          continue;
        }
        const word = powershellWord(element);
        if (word !== null) args.push(word);
      }
      commands.push({
        name: name.text.replace(/`(.)/g, "$1"),
        args,
        redirects,
        inputs: [],
        sub: false,
      });
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return commands;
};

/** tree-sitter, loaded once: `read` is null where the grammar found a syntax error. */
export type TreeSitter = {
  read: (command: string, dialect: ShellDialect) => Reading | null;
};

export const loadTreeSitter = async (): Promise<TreeSitter> => {
  await Parser.init({
    wasmBinary: readFileSync(modulePath("web-tree-sitter/web-tree-sitter.wasm")),
  });
  const parsers = {} as Record<ShellDialect, Parser>;
  for (const [dialect, file] of [
    ["posix", "tree-sitter-bash/tree-sitter-bash.wasm"],
    ["powershell", "tree-sitter-powershell/tree-sitter-powershell.wasm"],
  ] as const) {
    const parser = new Parser();
    parser.setLanguage(await Language.load(readFileSync(modulePath(file))));
    parsers[dialect] = parser;
  }
  return {
    read: (command, dialect) => {
      const tree = parsers[dialect].parse(command);
      if (!tree) return null;
      try {
        if (tree.rootNode.hasError) return null;
        return reading(
          dialect === "posix" ? posixCommands(tree.rootNode) : powershellCommands(tree.rootNode),
        );
      } finally {
        tree.delete();
      }
    },
  };
};

/**
 * A test title, not a command: `Given …, When …`, `G …, W …, T …`. The corpus
 * holds every string in the guards' tests, and these prose titles are the bulk
 * of what neither parser should be asked to read.
 */
export const isTestTitle = (literal: string): boolean =>
  /^(?:given|g) /i.test(literal) && /[,;] (?:when|then|w|t) /i.test(literal);

/** Whether `program` is on PATH. */
export const onPath = (program: string): boolean =>
  spawnSync(program, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const RESERVED =
  /^(?:!|\[\[|\]\]|\{|\}|case|coproc|do|done|elif|else|esac|fi|for|function|if|in|select|then|time|until|while)$/;
const LEADING_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[^\s'"\\]*\s+/;

/** Whether every newline in `command` is a line continuation (an odd run of backslashes before it). */
const continuedLines = (command: string): boolean =>
  [...command.matchAll(/(\\*)\n/g)].every((match) => match[1].length % 2 === 1);

/**
 * The text bash's argv probe may run for `command`, or null. Only a single
 * simple command with nothing that expands or runs: no `$`, backtick, `~`,
 * operator, redirect, parenthesis, newline or \x01, no reserved word first. Leading
 * plain assignments are dropped (they set the environment, not argv).
 */
export const bashProbeText = (literal: string): string | null => {
  const command = literal.trimEnd();
  // \x01 ends a probe's record in bashArgv's output.
  if (/[$`~;&|<>()\r]/.test(command) || command.includes("\x01") || !continuedLines(command))
    return null;
  let rest = command.trimStart();
  while (LEADING_ASSIGNMENT.test(rest)) rest = rest.replace(LEADING_ASSIGNMENT, "");
  const first = /^\S+/.exec(rest)?.[0];
  if (!first || RESERVED.test(first) || POSIX_ASSIGNMENT.test(first)) return null;
  return rest;
};

/**
 * Probes per bash process. One spawn per command took 3.9 s for the corpus on a
 * dev machine, and a third of it took 3.7 s on a CI runner (#1237); batched, 0.1 s.
 */
const BASH_BATCH = 200;

/** `text` as one single-quoted bash word. */
const singleQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Real bash's argv for each probe-able command, or null. It never runs the
 * command: the text follows a printer function (`__p <words>`), so bash only
 * splits, unquotes and brace-expands the words and prints them NUL-separated.
 * Belt and braces: restricted mode (no output redirects, no `/` in command
 * names), globbing off, an empty PATH and environment, a temp cwd, a timeout.
 *
 * Batched: each probe is `eval`ed from a single-quoted word, so a probe bash
 * cannot parse fails alone (eval returns 2, the batch goes on), and ends with
 * a `\x01<status>` record; a probe never holds `\x01`, so records split
 * unambiguously.
 */
export const bashArgv = (commands: string[]): Map<string, string[][]> => {
  const cwd = mkdtempSync(path.join(tmpdir(), "workit-shell-oracle-"));
  const found = new Map<string, string[][]>();
  const probes = commands.flatMap((command) => {
    const text = bashProbeText(command);
    return text === null ? [] : [{ command, text }];
  });
  try {
    for (let start = 0; start < probes.length; start += BASH_BATCH) {
      const batch = probes.slice(start, start + BASH_BATCH);
      const script = [
        "set -f",
        `__p() { for a in "$@"; do printf '%s\\0' "$a"; done; }`,
        ...batch.map(({ text }) => `eval ${singleQuoted(`__p ${text}`)}; printf '\\001%s\\0' "$?"`),
      ].join("\n");
      const run = spawnSync("bash", ["--noprofile", "--norc", "-r", "-c", script], {
        cwd,
        env: { PATH: "", LC_ALL: "C" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
      const records = run.stdout.split("\0").slice(0, -1);
      let argv: string[] = [];
      let at = 0;
      for (const record of records) {
        if (!record.startsWith("\x01")) {
          argv.push(record);
          continue;
        }
        // A comment alone prints nothing: no command. A probe bash cannot parse is left out.
        if (record === "\x010" && at < batch.length)
          found.set(batch[at].command, argv.length ? [argv] : []);
        at++;
        argv = [];
      }
      if (run.status !== 0 || at !== batch.length)
        throw new Error(
          `bash argv probe failed (exit ${run.status}${run.error ? `, ${run.error.message}` : ""}; ${at} of ${batch.length} probes ended)\nstderr: ${run.stderr}`,
        );
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return found;
};

// PowerShell's own parser (System.Management.Automation.Language.Parser): it
// parses, it never runs. Each command's elements: a constant's value, a
// parameter or any other expression as written; script blocks are dropped (their
// commands are listed on their own) and a name that is not a constant skips the
// command, as the tree-sitter reading does.
//
// Run with -File, never `-Command -`: fed on stdin, pwsh's interactive host writes
// cursor-mode escapes (ESC[?1h) to stdout around every line it reads (#1237 CI).
// The JSON goes to a file, so no host output can mix into it, written as UTF-8
// without a BOM on every OS. The input is read with -Raw and parsed with
// -InputObject inside @( ), so a one-command list stays a list. The output is
// built from List objects and passed with -InputObject (no pipeline unrolling of a
// one-element list), with -Depth past ConvertTo-Json's default of 2 (results >
// commands > argv).
const PWSH_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$StringAst = [System.Management.Automation.Language.StringConstantExpressionAst]
$ExpandableAst = [System.Management.Automation.Language.ExpandableStringExpressionAst]
$BlockAst = [System.Management.Automation.Language.ScriptBlockExpressionAst]
$CommandAst = [System.Management.Automation.Language.CommandAst]
$texts = @(ConvertFrom-Json -InputObject (Get-Content -Raw -LiteralPath $env:WORKIT_ORACLE_IN))
$results = [System.Collections.Generic.List[object]]::new()
foreach ($text in $texts) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput([string]$text, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) { $results.Add($null); continue }
  $commands = [System.Collections.Generic.List[object]]::new()
  foreach ($command in $ast.FindAll({ param($node) $node -is $CommandAst }, $true)) {
    $elements = @($command.CommandElements)
    if (-not ($elements[0] -is $StringAst)) { continue }
    $argv = [System.Collections.Generic.List[string]]::new()
    foreach ($element in $elements) {
      if ($element -is $BlockAst) { continue }
      if ($element -is $StringAst -or $element -is $ExpandableAst) { $argv.Add([string]$element.Value) }
      else { $argv.Add($element.Extent.Text) }
    }
    $commands.Add($argv)
  }
  $results.Add($commands)
}
$json = ConvertTo-Json -InputObject $results -Depth 8 -Compress
[System.IO.File]::WriteAllText($env:WORKIT_ORACLE_OUT, $json, [System.Text.UTF8Encoding]::new($false))
`;

/**
 * Real PowerShell's argv lists per command (its parser, nothing run); a parse
 * error leaves it out. Throws with pwsh's output when the oracle itself fails:
 * a non-zero exit, anything on stderr, no output, or output that is not one
 * result per command.
 */
export const pwshArgv = (commands: string[]): Map<string, string[][]> => {
  const dir = mkdtempSync(path.join(tmpdir(), "workit-shell-oracle-"));
  try {
    const input = path.join(dir, "in.json");
    const output = path.join(dir, "out.json");
    const script = path.join(dir, "oracle.ps1");
    writeFileSync(input, JSON.stringify(commands));
    writeFileSync(script, PWSH_SCRIPT);
    const run = spawnSync(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      {
        cwd: dir,
        env: { ...process.env, WORKIT_ORACLE_IN: input, WORKIT_ORACLE_OUT: output },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const text = existsSync(output) ? readFileSync(output, "utf8") : "";
    const fail = (why: string) =>
      new Error(
        `pwsh parser oracle failed (${why}; exit ${run.status}${run.error ? `, ${run.error.message}` : ""})\nstderr: ${run.stderr}\nstdout: ${run.stdout}\noutput: ${text.slice(0, 2_000)}`,
      );
    if (run.status !== 0) throw fail("non-zero exit");
    if (run.stderr.trim()) throw fail("stderr");
    if (!text.trim()) throw fail("no output");
    let results: unknown;
    try {
      results = JSON.parse(text);
    } catch (error) {
      throw fail(`unparseable output: ${(error as Error).message}`);
    }
    if (!Array.isArray(results) || results.length !== commands.length)
      throw fail(
        `${Array.isArray(results) ? results.length : "no"} results for ${commands.length} commands`,
      );
    const found = new Map<string, string[][]>();
    commands.forEach((command, index) => {
      const argv = (results as Array<string[][] | null>)[index];
      if (argv) found.set(command, argv);
    });
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Which reading the real shell's argv lists match: one side, both, or neither. */
export const realVerdict = (
  real: string[][],
  ours: Reading,
  theirs: Reading,
): "segmentsOf" | "tree-sitter" | "both" | "neither" => {
  const want = real
    .map((argv) => JSON.stringify(argv))
    .toSorted()
    .join("\n");
  const segmentsRight = ours.argv.join("\n") === want;
  const treeSitterRight = theirs.argv.join("\n") === want;
  if (segmentsRight && treeSitterRight) return "both";
  if (segmentsRight) return "segmentsOf";
  return treeSitterRight ? "tree-sitter" : "neither";
};

/**
 * Generated commands beyond the corpus: quoting variants, nested `$( )`,
 * heredocs, assignments and the wrappers the guards look through.
 */
export const generatedCommands = (dialect: ShellDialect): string[] => {
  const targets = ["git commit -m x", "rm -rf build", "workit check test"];
  if (dialect === "powershell")
    return [
      ...targets,
      ...targets.map((target) => `& { ${target} }`),
      ...targets.map((target) => `${target} > out.txt`),
      `git commit -m 'it''s'`,
      'git commit -m "a `"b`" c"',
      "git -C 'a b' status",
      "Remove-Item -Recurse -Force build; git status",
      "echo $(git rev-parse HEAD)",
      'echo "$(git rev-parse HEAD) x"',
      "Get-ChildItem | Where-Object { $_.Name } | Remove-Item",
      "$env:WORKIT_AGENT_ID = 'x'; workit check test",
      "git status # comment",
      "git status <# block #> --short",
      "Start-Process git -ArgumentList 'status'",
      "cmd /c git status",
    ];
  const wrappers = [
    "",
    "timeout 5 ",
    "env ",
    "env A=1 ",
    "env -u X ",
    "nice -n 5 ",
    "sudo ",
    "command ",
    "exec ",
    "nohup ",
    "A=1 B='x y' ",
  ];
  const quotings = [
    (word: string) => word,
    (word: string) => `'${word}'`,
    (word: string) => `"${word}"`,
    (word: string) => `${word[0]}'${word.slice(1)}'`,
    (word: string) => `\\${word}`,
    (word: string) => `$'${word}'`,
  ];
  return [
    ...wrappers.flatMap((wrapper) => targets.map((target) => wrapper + target)),
    ...quotings.flatMap((quote) => targets.map((target) => target.replace(/^\S+/, quote))),
    ...targets.flatMap((target) => [
      `bash -c '${target}'`,
      `sh -c "${target}"`,
      `echo "$(${target})"`,
      `echo $(echo $(${target}))`,
      `x=\`${target}\``,
      `${target} > out.txt 2>&1`,
      `${target} >> 'a b'.log`,
      `${target} < in.txt`,
      `${target} && git status || true`,
      `cat <<'EOF' | ${target}\nbody\nEOF`,
      `cat <<EOF\n$(${target})\nEOF`,
      `(${target}); git status`,
      `{ ${target}; }`,
      `${target} # trailing comment`,
    ]),
    "git commit -m 'a b' -m \"c $d\"",
    "git commit -m a\\ b",
    "git co{mmit,nfig} -m x",
    "rm -rf {a,b}/c",
    'rm -rf "{a,b}"',
    "rm -rf '{a,b}'",
    "printf '%s\\n' a b",
    "git -c core.hooksPath=/dev/null commit -m x",
    "GIT_DIR=/x git status",
    "export A=1 B; git status",
    "declare -x WORKIT_SESSION_ID=x",
    "unset HOME; git status",
  ];
};
