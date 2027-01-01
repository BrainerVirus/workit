// What the mod's band asks (hooks/catch-up-flow.ts): the catch-up as of now. This
// process, run as `bin/workit-hook.mjs` with an event of our own, reads it; the mod
// cannot, and the prompt does not wait for it. Its own file in dist/: src/hook.ts
// loads it for that event alone.
import type { BandAbsence } from "@workit-dev/core/src/catch-up-band";
import { bandData, type BandData } from "@workit-dev/core/src/catch-up-band-tabs";
import { catchUpMode } from "@workit-dev/core/src/core/config";
import {
  askedInThread,
  CATCH_UP_COMMAND,
  noteAsked,
} from "@workit-dev/core/src/hooks/catch-up-show";
import { inThread } from "@workit-dev/core/src/hooks/catch-up-thread";
import type { HookInput } from "@workit-dev/core/src/hooks/protocol";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * `last`: what the mod got before, to stay with the same absence; empty when it cannot be told.
 * A band that stands there (`isStanding`) ends with the setting; what the person asks for does not.
 * Asked for (`isAsked`) in a thread of T3 Code, which cannot show a pane, it is what the mod has to
 * send to the agent, so that it draws the card; where no card comes, the text.
 */
export const catchUpStep = (
  payload: Record<string, unknown>,
): BandData | { isOff: true } | { prompt: string } | { text: string } | Record<string, never> => {
  try {
    if (payload.isStanding === true && catchUpMode() === "off") return { isOff: true };
    if (payload.isAsked === true && inThread("claude_code", process.env)) {
      const input: HookInput = {
        host: "claude_code",
        cwd: text(payload.cwd),
        session: { id: text(payload.session_id), agentId: null, agentType: null, parentId: null },
        permissionMode: null,
        transcriptPath: null,
        event: { kind: "context.turn", prompt: `/${CATCH_UP_COMMAND}` },
      };
      const release = noteAsked(input);
      const found = askedInThread(input);
      release();
      // In a block, so that the hooks do not take it for the person's words.
      if (found && !found.text)
        return { prompt: `<workit-catch-up>\n${found.note}\n</workit-catch-up>` };
      // That app reads it as Markdown, behind the name of the plugin.
      return found ? { text: `\n\`\`\`\n${found.text}\n\`\`\`` } : {};
    }
    const last = (payload.last ?? null) as BandAbsence | null;
    return bandData(text(payload.cwd), text(payload.session_id), last) ?? {};
  } catch {
    return {};
  }
};
