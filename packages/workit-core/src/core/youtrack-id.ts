// One definition of a YouTrack issue id for every check (#1148). A project's
// short name may be mixed case (`brCLAROdevops-1362`): a letter, then letters
// in either case, digits or `_`; then a dash and the issue number.

/** An issue id as a regex source, unanchored: compose it into a path or text pattern. */
export const ISSUE_ID = "[A-Za-z][A-Za-z0-9_]*-\\d+";

/** Exactly one issue id. */
export const ISSUE_RE = new RegExp(`^${ISSUE_ID}$`, "u");

/**
 * A project short name found inside free text (a branch name, a sentence):
 * it holds an uppercase letter, so a lowercase word with a number
 * (`fix/opencode-1148`, `utf-8`) is never read as an issue.
 */
export const PROJECT_IN_TEXT = "(?=[A-Za-z0-9_]*[A-Z])[A-Za-z][A-Za-z0-9_]*";

/** An issue id inside free text: a PROJECT_IN_TEXT short name, a dash, the number. */
export const ISSUE_IN_TEXT = `${PROJECT_IN_TEXT}-\\d+`;

/** Whether `text` is exactly one issue id. */
export const isIssueId = (text: string): boolean => ISSUE_RE.test(text);
