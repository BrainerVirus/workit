// Show, then post (#1196): a `workit youtrack` write posts only a text whose
// sha256 an earlier print showed the agent to paste to the user (`--show`,
// youtrack-tools showDraft). A host's yes alone is not proof a person read the
// text: OpenCode's auto accept answers every ask. Each print is kept per
// target in the state dir, outside any repo; the verb and the hook's ask read
// it from the same file, so a call whose text was never shown is neither asked
// nor posted. No network and no config read: the hook stays cheap.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./logger";

/** Where the last print for `target` is kept. */
export const draftFile = (target: string): string =>
  path.join(
    resolveStateDir(),
    "drafts-shown",
    `${createHash("sha256").update(target).digest("hex").slice(0, 24)}.json`,
  );

export const draftSha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The draft targets a `workit youtrack` write prints under. */
export const commentDraftTarget = (issue: string): string => `youtrack:${issue}:comment`;
export const timeDraftTarget = (issue: string): string => `youtrack:${issue}:time`;
export const newIssueDraftTarget = (project: string, summary: string): string =>
  `youtrack:${project}:new:${summary.trim()}`;

/** The text printed last for `target`, or null when none was (or it cannot be read). */
export const lastShownText = (target: string): string | null => {
  try {
    const saved = JSON.parse(readFileSync(draftFile(target), "utf8")) as {
      target?: unknown;
      text?: unknown;
    };
    return saved.target === target && typeof saved.text === "string" ? saved.text : null;
  } catch {
    return null;
  }
};

/** Whether the text printed last for `target` is exactly `text`. */
export const draftWasShown = (target: string, text: string): boolean => {
  const shown = lastShownText(target);
  return shown !== null && draftSha(shown) === draftSha(text);
};
