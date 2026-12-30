/**
 * The proof block of a PR description: what Workit's ledger holds for the PR's
 * head, between two marker comments. `pr create`, `pr edit` and `ledger verdict`
 * write it, over the one line that stood there. The markers are a convention,
 * not a signature.
 */
import { DEFAULT_CHECK_NAMES } from "../check-config";
import { diffRaw } from "../git/rev";
import { verdictRows } from "../ledger-queries";
import { checkVerdictsCovered, type CoveredCheck } from "../verdict-cover";
import { committedChecks } from "./policy/check-evidence";
import { PROOF_END, PROOF_START, configuredRuns, withoutFences } from "./pr-template";
import { workspaceShared } from "./workspaces";

const short = (sha: string): string => sha.slice(0, 7);

/**
 * `lint, typecheck passed; test failed`: the configured checks run on `head`.
 * A check that only this machine's config names is counted, never named.
 */
function checksText(cwd: string, head: string): string {
  const runs = [...configuredRuns(cwd, head)];
  const open = committedChecks(cwd, head) ?? DEFAULT_CHECK_NAMES;
  const listed = (passed: boolean): string[] => {
    const names = runs.filter(([, result]) => result === passed).map(([name]) => name);
    const named = names.filter((name) => open.has(name));
    const hidden = names.length - named.length;
    if (hidden) named.push(`${hidden} private check${hidden === 1 ? "" : "s"}`);
    return named.length ? [`${named.join(", ")} ${passed ? "passed" : "failed"}`] : [];
  };
  return [...listed(true), ...listed(false)].join("; ");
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
  if (!verdict.head) return `${text} (stale: names no commit)`;
  if (verdict.head === head) return text;
  const applies = check.head === head && (accepted || entry?.current === true);
  return `${text} (${applies ? "carried from" : "stale: reviewed"} ${short(verdict.head)})`;
}

/** The block's line, null where none may stand; `recorded` when the ledger holds a check or a verdict. */
export type Proof = { line: string | null; recorded: boolean };

/**
 * What this machine's ledger holds for `head` of `branch`. A `shared`
 * workspace never names Workit, so it gets no block.
 */
export function proofOf(cwd: string, pr: { branch: string | null; head: string | null }): Proof {
  const { branch, head } = pr;
  if (!branch || !head || workspaceShared(cwd).enabled) return { line: null, recorded: false };
  const checks = checksText(cwd, head);
  const rows = verdictRows(cwd);
  const review = rows.ok ? reviewText(checkVerdictsCovered(cwd, branch, rows.value), head) : "";
  const ran = checks ? `Head ${short(head)}: ${checks}` : `No check recorded for ${short(head)}`;
  return { line: `${ran} · Review: ${review || "none"}`, recorded: Boolean(checks || review) };
}

/** A marker is Workit's only when it is alone on its line; one in a sentence or a quote is text. */
const alone = (mark: string): string => `^[ \\t]*${mark}[ \\t]*$`;
/** A start line, one line and an end line, or a marker line by itself: never any other text. */
const BLOCK = new RegExp(
  `${alone(PROOF_START)}\\r?\\n.*\\r?\\n${alone(PROOF_END)}|${alone(PROOF_START)}|${alone(PROOF_END)}`,
  "mu",
);

/** Where a body without markers takes the block: the end of its Proof section; null without one. */
function proofSection(text: string): number | null {
  const lines = withoutFences(text);
  const from = lines.findIndex((line) => /^\s{0,3}#{1,6}\s+proof\s*#*\s*$/iu.test(line));
  if (from < 0) return null;
  const next = lines.findIndex((line, at) => at > from && /^\s{0,3}#{1,6}\s/u.test(line));
  return next < 0
    ? text.length
    : text
        .split(/(?<=\n)/u)
        .slice(0, next)
        .join("").length;
}

/**
 * `body` with every block and stray marker line taken out and `proof` where the
 * first one was. Lines typed between two markers stay, below the block, unless
 * there is only one. A body with neither marker lines nor a Proof heading gets
 * a block only when there is something recorded to show.
 */
export function withProof(body: string, { line, recorded }: Proof): string {
  const text = body.trimEnd();
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  let parts = text.split(BLOCK);
  if (parts.length === 1) {
    const at = proofSection(text);
    if (line === null || (at === null && !recorded)) return body;
    parts = [text.slice(0, at ?? text.length), text.slice(at ?? text.length)];
  }
  const [before, ...after] = parts;
  const block = line === null ? "" : [PROOF_START, line, PROOF_END].join(eol);
  const rest = after.map((part) => part.replace(/^(?:[ \t]*\r?\n)+/u, ""));
  const kept = [before, block, ...rest].map((part) => part.trimEnd()).filter(Boolean);
  return kept.join(eol + eol) + body.slice(text.length);
}

/** Whether `body` holds a proof block, or a marker line, to refresh. */
export const hasProof = (body: string): boolean => BLOCK.test(body);

/** A visible surface, by file name alone: components, pages and styles, docs, tests and stories left out. */
const VISIBLE = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|sass|less)$/iu;
const NOT_SHIPPED =
  /(?:^|\/)(?:docs|tests?|__tests__|specs?|fixtures)\/|\.(?:test|spec|stories)\.[^/]+$/iu;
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
  const changed = diffRaw(cwd, fork, "HEAD") ?? [];
  // A removed file has nothing to show, and one whose content was there before only moved.
  const before = new Set(changed.map((entry) => entry.oldBlob));
  const files = changed
    .filter((entry) => entry.newMode !== "000000" && !before.has(entry.newBlob))
    .map((entry) => entry.path)
    .filter((file) => VISIBLE.test(file) && !NOT_SHIPPED.test(file));
  if (!files.length) return null;
  const more = files.length > 1 ? ` (+${files.length - 1} more)` : "";
  return `${files[0]}${more} is something a person sees and the body has no picture: add one before and one after, or say in Not tried why there is none`;
}
