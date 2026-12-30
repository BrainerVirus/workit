/**
 * The PR description template a workspace fills (`prTemplate`) and the check
 * `workit pr create` runs on a body: every template heading present, none of
 * the template's HTML placeholder comments left.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { loadCheckConfig, type NamedCheck } from "../check-config";
import { headSha } from "../git/rev";
import { localCheckRows } from "./policy/check-evidence";
import { PR_TEMPLATE_DIRS, PR_TEMPLATE_FILES, findPrTemplate, repoRoot } from "./repo-context";
import { checksAt } from "../ledger-queries";

/** The two lines around the block Workit writes from its ledger (pr-proof.ts). */
export const PROOF_START = "<!-- workit:proof -->";
export const PROOF_END = "<!-- /workit:proof -->";

/** Workit's own template, explained by `references/pr-body.md` in the ship skill. */
export const WORKIT_PR_TEMPLATE = `<!-- What was wrong, then what happens now: 1-3 sentences in the user's words, no heading. -->

## Proof

<!-- What you did on the real thing and what you saw. Something a person sees: a Before | After table with pictures, or a short video for movement. Logic, a crash, speed: the log lines that matter, folded in <details>, or a table of numbers. Docs, tests, a rename: one line. -->

## Not tried

<!-- What you left out or could not check; else "Nothing left out." -->

<!-- Only when it is hard to undo or can break others: a "## Risk" heading with who breaks and how to undo it. Else delete this comment. -->
`;

/** Where `auto` and `repo` look, for a refusal that names them. */
export const PR_TEMPLATE_LOOKED_IN: readonly string[] = [
  ...PR_TEMPLATE_FILES,
  ...PR_TEMPLATE_DIRS.map((dir) => `${dir}/*.md (one file)`),
];

export type PrTemplate = {
  /** The workspace setting that chose it: auto, repo, workit or a path. */
  setting: string;
  source: "repo" | "workit";
  /**
   * Whether `workit pr create` checks a body against it: a repo template, or
   * Workit's when the workspace sets `prTemplate: workit`. Under `auto` in a
   * repo with no template, Workit's is only a suggestion.
   */
  enforced: boolean;
  /** Repo-relative path of the repo template; null for Workit's. */
  path: string | null;
  content: string;
  headings: string[];
};

export type PrTemplateResult =
  | { ok: true; template: PrTemplate }
  | {
      ok: false;
      reason: "pr_template_missing";
      setting: string;
      /** The paths searched (repo) or the one configured (a path). */
      lookedIn: string[];
    };

const fromRepo = (setting: string, root: string, rel: string): PrTemplate => {
  const content = readFileSync(path.join(root, ...rel.split("/")), "utf8");
  return {
    setting,
    source: "repo",
    path: rel,
    content,
    headings: markdownHeadings(content),
    enforced: true,
  };
};

const isFile = (file: string): boolean => {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The template `setting` picks for the repo at cwd. */
export function resolvePrTemplate(cwd: string, setting: string): PrTemplateResult {
  const root = path.resolve(repoRoot(cwd));
  const workit: PrTemplate = {
    setting,
    source: "workit",
    path: null,
    content: WORKIT_PR_TEMPLATE,
    headings: markdownHeadings(WORKIT_PR_TEMPLATE),
    enforced: setting === "workit",
  };
  if (setting === "workit") return { ok: true, template: workit };
  if (setting === "auto" || setting === "repo") {
    const found = findPrTemplate(root);
    if (found) return { ok: true, template: fromRepo(setting, root, found) };
    return setting === "auto"
      ? { ok: true, template: workit }
      : {
          ok: false,
          reason: "pr_template_missing",
          setting,
          lookedIn: [...PR_TEMPLATE_LOOKED_IN],
        };
  }
  return isFile(path.join(root, ...setting.split("/")))
    ? { ok: true, template: fromRepo(setting, root, setting) }
    : {
        ok: false,
        reason: "pr_template_missing",
        setting,
        lookedIn: [setting],
      };
}

/** Markdown with fenced code blocks blanked, so neither headings nor comments inside them count. */
export const withoutFences = (text: string): string[] => {
  let fence: string | null = null;
  return text.split(/\r?\n/u).map((line) => {
    const marker = /^\s{0,3}(`{3,}(?!.*`)|~{3,})/u.exec(line)?.[1];
    if (marker && (fence === null || marker.startsWith(fence))) {
      fence = fence === null ? marker : null;
      return "";
    }
    return fence === null ? line : "";
  });
};

const stripComments = (text: string): string => text.replaceAll(/<!--[\s\S]*?-->/gu, "");

const normalize = (text: string): string => text.replaceAll(/\s+/gu, " ").trim().toLowerCase();

/** ATX headings (`#` to `######`) outside code fences and HTML comments, in order. */
export function markdownHeadings(text: string): string[] {
  return stripComments(withoutFences(text).join("\n"))
    .split("\n")
    .map((line) => /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/u.exec(line)?.[1]?.trim() ?? "")
    .filter(Boolean);
}

/** The HTML comments of `text` outside code fences. */
const htmlComments = (text: string): string[] =>
  withoutFences(text)
    .join("\n")
    .match(/<!--[\s\S]*?-->/gu) ?? [];

export type PrBodyCheck = {
  /** Template headings the body has no heading for (text compared case-insensitively). */
  missingHeadings: string[];
  /** Template placeholder comments still in the body. */
  leftComments: string[];
};

/** What a body leaves unfilled of `template`; both lists empty when it is filled. */
export function checkPrBody(body: string, template: PrTemplate): PrBodyCheck {
  const have = new Set(markdownHeadings(body).map(normalize));
  const bodyComments = new Set(htmlComments(body).map(normalize));
  return {
    missingHeadings: template.headings.filter((heading) => !have.has(normalize(heading))),
    leftComments: [...new Set(htmlComments(template.content))].filter(
      (comment) =>
        comment !== PROOF_START && comment !== PROOF_END && bodyComments.has(normalize(comment)),
    ),
  };
}

/** `the repo template <path>` or `Workit's template`, for messages. */
export const templateLabel = (template: PrTemplate): string =>
  template.path ? `the repo template ${template.path}` : "Workit's template";

/** A tick box at the start of a line, behind any list, quote or table marks. */
const BOX = /^((?:[\s>|*+-]|\d+[.)])*\[)[ xX]\](?![([:])/u;
const TICKED = /\[[xX]\]$/u;

/**
 * The words of `text` with a space on both sides, so one text holds another's
 * as whole words: markup, quotes, prompt signs and closing punctuation dropped.
 */
const wordsOf = (text: string): string =>
  ` ${text
    .replaceAll(/<!--[^]*?-->|<\/?\w+>|&#?\w+;/gu, " ")
    .replaceAll(/[*_~\\\p{Cf}]/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}./:-]+/u)
    .map((word) => word.replace(/[.:-]+$/u, ""))
    .filter(Boolean)
    .join(" ")} `;

/** The list item that starts on `lines[at]`, up to the next box, item, heading or paragraph. */
function itemAt(lines: readonly string[], at: number): string {
  const bare = (line: string): string => line.replace(/^(?:\s*>)+ ?/u, "");
  const indent = (line: string): number => bare(line).search(/\S/u);
  let blank = false;
  let end = at + 1;
  for (; end < lines.length; end += 1) {
    const line = lines[end];
    const own = indent(line);
    const starts = blank || /^\s*(?:[-*+]|\d+[.)]|#+)\s/u.test(bare(line));
    if (own >= 0 && (BOX.test(line) || (starts && own <= indent(lines[at])))) break;
    blank = own < 0;
  }
  return lines.slice(at, end).join("").replace(BOX, "");
}

/** The last clean run of each configured check on `head`, by name: whether it passed. */
export function configuredRuns(cwd: string, head: string): Map<string, boolean> {
  const runs = checksAt(cwd, [head]);
  const last = new Map<string, boolean>();
  for (const row of runs.ok ? localCheckRows(runs.value) : [])
    if (row.configured && !row.dirty) last.set(row.name, row.passed);
  return last;
}

/**
 * `body` with a ticked box turned back to `[ ]` when its item names a
 * configured check, by its command or as `workit check <name>`, that is not in
 * `passed`. Neither the wording around the command nor a code fence matters. A
 * command of one word may be a plain word of a sentence, so it names no check.
 * A box that names no check keeps what the body says.
 */
export function uncheckUnbacked(
  body: string,
  checks: readonly NamedCheck[],
  passed: ReadonlySet<string>,
): { body: string; unchecked: string[] } {
  const unbacked = checks
    .flatMap(({ name, accepts }) =>
      passed.has(name)
        ? []
        : [["workit", "check", name], ...accepts.filter((argv) => argv.length > 1)],
    )
    .map((argv) => wordsOf(argv.join(" ")));
  const unchecked: string[] = [];
  const lines = body.split(/(?<=\n)/u);
  const honest = lines.map((line, at) => {
    const box = BOX.exec(line)?.[0];
    if (!box || !TICKED.test(box)) return line;
    const item = wordsOf(itemAt(lines, at));
    if (!unbacked.some((command) => item.includes(command))) return line;
    unchecked.push(line.slice(box.length).trim());
    return `${box.slice(0, -2)} ]${line.slice(box.length)}`;
  });
  return { body: honest.join(""), unchecked };
}

/** What `workit pr create` and `pr edit` send for `body`: no tick a check of `head` does not back. */
export function honestPrBody(
  cwd: string,
  body: string,
  head: string | null = headSha(cwd),
): { body: string; unchecked: string[] } {
  const runs = head ? configuredRuns(cwd, head) : new Map<string, boolean>();
  const passed = new Set([...runs].filter(([, result]) => result).map(([name]) => name));
  return uncheckUnbacked(body, loadCheckConfig(cwd).checks, passed);
}
