// Whether Claude Code's mod hears the person at all: the prompt hook, which every
// version runs, says that it did not, and the mod's own step takes that back
// (hooks/requests.ts `markUnread`). Apart from the rest, which only the mod needs.
import { requestsSetting } from "../core/config";
import { setUnread } from "../requests-texts";
import { typedByPerson } from "./person-seen";
import type { HookInput } from "./protocol";

/** Not a slash command (`/review 12`): nothing reads those. */
export const COMMAND = /^\s*\/[\w:.-]+(?:\s|$)/u;

export function expectMod(input: HookInput, prompt: string | null | undefined): void {
  try {
    if (input.host !== "claude_code" || requestsSetting().mode === "off") return;
    const at = prompt && !COMMAND.test(prompt) ? typedByPerson(input, prompt) : null;
    if (at)
      setUnread(
        at.store,
        input.host,
        "Workit's mod did not hear the last message; Claude Code 2.1.288 does not load it, update Claude Code",
      );
  } catch {
    // Only the reason is lost.
  }
}
