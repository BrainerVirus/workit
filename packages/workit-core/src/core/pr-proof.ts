/**
 * The proof block of a PR description: what Workit's ledger holds for the PR's
 * head, between two marker comments. `pr create`, `pr edit` and `ledger verdict`
 * write it, so whatever an agent typed between the markers is dropped. The
 * markers are a convention, not a signature.
 */
import { diffRaw } from "../git/rev";
import { checksAt, verdictRows } from "../ledger-queries";
import { checkVerdictsCovered, type CoveredCheck } from "../verdict-cover";
import { localCheckRows } from "./policy/check-evidence";
import { PROOF_END, PROOF_START, withoutFences } from "./pr-template";
import { workspaceShared } from "./workspaces";

const short = (sha: string): string => sha.slice(0, 7);

/** `lint, typecheck passed; test failed`: the last clean run of each configured check on `head`. */
function checksText(cwd: string, head: string): string {
  const runs = checksAt(cwd, [head]);
  const last = new Map<string, boolean>();
  for (const row of runs.ok ? localCheckRows(runs.value) : [])
    if (row.configured && !row.dirty) last.set(row.name, row.passed);
  const named = (passed: boolean): string[] => {
    const names = [...last].filter(([, result]) => result === passed).map(([name]) => name);
    return names.length ? [`${names.join(", ")} ${passed ? "passed" : "failed"}`] : [];
  };
  return [...named(true), ...named(false)].join("; ");
}

/** `verified (live), not by the author`, and the commit it judged when that is not `head`. */
function reviewText(check: CoveredCheck, head: string): string {
  const { accepted } = check.accepted;
  const verdict = check.accepted.verdict ?? check.selfVerdict ?? check.current.verdict;
  if (!verdict) return "";
  const entry = check.verdicts.find((item) => item.verdict.id === verdict.id);
  const by =
    accepted || entry?.independent
      ? "not by the author"
      : verdict.self === true || entry?.reasons.includes("author_session")
        ? "by the author"
        : "not accepted";
  const text = `${String(verdict.result)} (${String(verdict.kind)}), ${by}`;
  if (verdict.head === head || !verdict.head) return text;
  const applies = check.head === head && (accepted || entry?.current === true);
  return `${text} (${applies ? "carried from" : "stale: reviewed"} ${short(verdict.head)})`;
}

/** The block's line for `head` of `branch`; `recorded` is false when the ledger holds neither a check nor a verdict. */
function proofLine(cwd: string, branch: string, head: string): { line: string; recorded: boolean } {
  const checks = checksText(cwd, head);
  const rows = verdictRows(cwd);
  const review = rows.ok ? reviewText(checkVerdictsCovered(cwd, branch, rows.value), head) : "";
  return {
    line: `Head ${short(head)}: ${checks || "no check recorded"} · Review: ${review || "none"}`,
    recorded: Boolean(checks || review),
  };
}

type Split = { lines: string[]; at: number | null; block: string | null };

/** `body` without its proof blocks and stray markers: where the first one was, and what it held. */
function splitProof(body: string): Split {
  const source = body.split(/\r?\n/u);
  const marks = withoutFences(body).map((line) => line.trim());
  const split: Split = { lines: [], at: null, block: null };
  for (let index = 0; index < source.length; index += 1) {
    if (marks[index] === PROOF_START) {
      split.at ??= split.lines.length;
      const next = marks.findIndex(
        (mark, later) => later > index && (mark === PROOF_START || mark === PROOF_END),
      );
      if (next > 0 && marks[next] === PROOF_END) {
        split.block ??= source
          .slice(index + 1, next)
          .join("\n")
          .trim();
        index = next;
      }
    } else if (marks[index] !== PROOF_END) split.lines.push(source[index]);
  }
  return split;
}

/** Where a body without markers takes the block: the end of its Proof section; null without one. */
function proofSection(lines: readonly string[]): number | null {
  const headings = withoutFences(lines.join("\n")).map((line) => /^\s{0,3}#{1,6}\s/u.test(line));
  const proof = lines.findIndex(
    (line, index) => headings[index] && /^\s*#+\s+proof\s*#*\s*$/iu.test(line),
  );
  if (proof < 0) return null;
  const next = headings.indexOf(true, proof + 1);
  return next < 0 ? lines.length : next;
}

const place = ({ lines, at }: Split, block: string | null): string => {
  const index = at ?? proofSection(lines) ?? lines.length;
  return [
    lines.slice(0, index).join("\n").trimEnd(),
    block === null ? "" : `${PROOF_START}\n${block}\n${PROOF_END}`,
    lines
      .slice(index)
      .join("\n")
      .replace(/^\s*\n/u, "")
      .trimEnd(),
  ]
    .filter(Boolean)
    .join("\n\n");
};

/**
 * `body` with its proof block as the ledger has it now. With nothing recorded
 * here for the head, the block the forge holds (`published`: another machine
 * may have written it) stays, and a body with neither the markers nor a Proof
 * heading is left as it is.
 * A `shared` workspace never names Workit, so it gets no block.
 */
export function withProof(
  cwd: string,
  body: string,
  pr: { branch: string | null; head: string | null; published?: string },
): string {
  const split = splitProof(body);
  const marked = split.at !== null;
  if (workspaceShared(cwd).enabled) return marked ? place(split, null) : body;
  if (!pr.head || !pr.branch) return body;
  const { line, recorded } = proofLine(cwd, pr.branch, pr.head);
  if (recorded) return place(split, line);
  const published = pr.published === undefined ? null : splitProof(pr.published).block;
  if (published) return place(split, published);
  return marked || proofSection(split.lines) !== null ? place(split, line) : body;
}

/** Whether `body` holds a proof block to refresh. */
export const hasProof = (body: string): boolean => splitProof(body).at !== null;

/** A visible surface, by file name alone: components, pages and styles, tests and stories left out. */
const VISIBLE = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|sass|less)$/iu;
const NOT_SHIPPED =
  /(?:^|\/)(?:tests?|__tests__|specs?|fixtures)\/|\.(?:test|spec|stories)\.[^/]+$/iu;
/** A Markdown or HTML picture or video, or a file the forge hosts. */
const PICTURE =
  /!\[[^\]]*\]\([^)\s]|<(?:img|video|picture)\b|https:\/\/github\.com\/user-attachments\/assets\/|\]\(\/uploads\//iu;
const PICTURE_WORD = /\b(?:pictures?|screenshots?|images?|videos?|recordings?)\b/iu;

/** The text under the body's Not tried heading. */
const notTried = (body: string): string =>
  /^\s{0,3}#{1,6}\s+not tried\s*#*\s*\n(.*?)(?=^\s{0,3}#{1,6}\s|(?![\s\S]))/imsu.exec(body)?.[1] ??
  "";

/**
 * One line of advice when `fork..head` changes a visible surface and the body
 * neither shows a picture nor says in Not tried why there is none; else null.
 */
export function pictureAdvice(cwd: string, fork: string | null, body: string): string | null {
  const text = withoutFences(body)
    .join("\n")
    .replaceAll(/<!--[\s\S]*?-->/gu, "");
  if (!fork || PICTURE.test(text) || PICTURE_WORD.test(notTried(text))) return null;
  const files = (diffRaw(cwd, fork, "HEAD") ?? [])
    .map((entry) => entry.path)
    .filter((file) => VISIBLE.test(file) && !NOT_SHIPPED.test(file));
  if (!files.length) return null;
  const more = files.length > 1 ? ` (+${files.length - 1} more)` : "";
  return `${files[0]}${more} is something a person sees and the body has no picture: add one before and one after, or say in Not tried why there is none`;
}
