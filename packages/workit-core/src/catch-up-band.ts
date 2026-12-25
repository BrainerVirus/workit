// The catch-up goes to the band above the prompt in Claude Code (docs/specs/catch-up.md).
// The plugin's mod draws it and lives in the host's own process; the prompt hook,
// which finds that the person is back, is another one. They meet in two small files
// in the plugin's data folder: at each message the mod says whether the band can be
// seen, and a hook that finds so leaves the absence and today's text there. Then the
// mod asks a process of its own for the tabs (catch-up-band-tabs.ts), so the prompt waits
// for no more than before.
import fs from "node:fs";
import path from "node:path";
import type { CatchUp } from "./catch-up";

/** The mod speaks at each message, right before the hook runs: an older word is of a mod that is gone. */
const FRESH_MS = 30_000;
const DAY_MS = 86_400_000;

/** What a band tells of: it stays the same absence when its content is read anew. */
export type BandAbsence = Pick<CatchUp, "away" | "view">;
type HandOver = BandAbsence & {
  /** What the person would have read in the conversation; the mod prints it when it cannot draw. */
  text: string;
};

/** Beside the mod's own `fileOf` (workit-claude-code/hooks/catch-up-flow.ts). */
const fileOf = (env: NodeJS.ProcessEnv, session: string, kind: "seen" | "back"): string | null =>
  env.CLAUDE_PLUGIN_DATA && /^[\w-]+$/u.test(session)
    ? path.join(env.CLAUDE_PLUGIN_DATA, `catch-up-${session}.${kind}.json`)
    : null;

/** Whether this session's mod said, for this very message, that the band can be seen. */
const isSeen = (file: string, env: NodeJS.ProcessEnv): boolean => {
  const said = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
  return (
    said?.shows === true &&
    said.pid === (env.CLAUDE_PID ?? null) &&
    typeof said.at === "number" &&
    Math.abs(Date.now() - said.at) < FRESH_MS
  );
};

/** What sessions left that ended before their mod took it. */
const dropOld = (dir: string): void => {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (
      /^catch-up-[\w-]+\.(?:seen|back)\.json$/u.test(name) &&
      Date.now() - fs.statSync(file).mtimeMs > DAY_MS
    )
      fs.rmSync(file, { force: true });
  }
};

/** Leaves the catch-up to the band; false when nobody would see it there. Never throws. */
export const handToBand = (
  session: string,
  { away, view }: BandAbsence,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  try {
    const seen = fileOf(env, session, "seen");
    const back = fileOf(env, session, "back");
    if (!seen || !back || !isSeen(seen, env)) return false;
    // In one step: the mod may look at any time.
    fs.writeFileSync(`${back}.tmp`, JSON.stringify({ away, view, text } satisfies HandOver), {
      mode: 0o600,
    });
    fs.renameSync(`${back}.tmp`, back);
  } catch {
    return false;
  }
  try {
    dropOld(env.CLAUDE_PLUGIN_DATA!);
  } catch {
    // The next one does.
  }
  return true;
};
