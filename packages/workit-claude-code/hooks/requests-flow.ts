// What the mod does with a typed message (docs/specs/requests.md), without a
// `claude-code` import, so the repo's tests load it: hooks/register.tsx gives it
// the engine's calls. Where Workit's config is, the plugin's own process says:
// a mod has no `node:` modules, so it cannot load core/workit-paths.mjs.

type Said = { role: string; text: string };
export type Reading = {
  config?: string;
  noted?: string;
  message?: string;
  model?: string;
  system?: string;
  prompt?: string;
};
type Completion =
  | { isAnswered: true; text: string }
  | { isAnswered: false; reason: string; status?: number | null };

export type RequestsPort = {
  /** One step in the plugin's own process (src/requests.ts). */
  step(payload: Record<string, unknown>): Promise<Reading>;
  readFile(file: string): Promise<string>;
  session(): Promise<string>;
  messages(): Promise<readonly Said[]>;
  complete(ask: { model: string; system?: string; prompt: string }): Promise<Completion>;
};

type Prompt = { text: string; origin?: { kind: string }; command?: unknown; isMeta?: boolean };

const MAX_READINGS = 10;

/** Whether the config turns `requests` on. */
export const takesRequests = (config: string): boolean => {
  try {
    return (JSON.parse(config) as { requests?: unknown } | null)?.requests === "silent";
  } catch {
    return false;
  }
};

/** Whether the person typed it, here or on their phone: no command, program, schedule or other session. */
export const typedHere = ({ origin, command, isMeta }: Omit<Prompt, "text">): boolean =>
  (origin?.kind === "composer" || origin?.kind === "bridge") && !command && !isMeta;

/** The agent's last words before the person's message `prompt`; the last ones when that is not there yet. */
export const answerBefore = (messages: readonly Said[], prompt: string): string => {
  const at = messages.findLastIndex(
    ({ role, text }) => role === "user" && text.trim() === prompt.trim(),
  );
  const before = at < 0 ? messages : messages.slice(0, at);
  return before.findLast(({ role, text }) => role === "assistant" && text.trim())?.text ?? "";
};

/** Why the small model gave no answer, in the words of core's `takeRequests`. */
export const failureOf = ({ reason, status }: { reason: string; status?: number | null }) => {
  if (status === 429 || status === 529) return "limit";
  return /time/iu.test(reason) ? "slow" : "error";
};

const promptsIn = (messages: readonly Said[]): string[] =>
  messages.flatMap(({ role, text }) => (role === "user" && text.trim() ? [text] : []));

/**
 * The prompts of `seen` that a rewind took back: it leaves the first ones as they
 * were, where a compaction puts a summary first. Older hosts have no event for it.
 */
export const takenBack = (seen: readonly string[], now: readonly string[]): string[] =>
  now.length < seen.length && now.every((text, at) => text === seen[at])
    ? seen.slice(now.length)
    : [];

export const createRequestsFlow = () => {
  let config: string | undefined;
  let wasOn = false;
  /** The prompts that stood in the transcript of `session` when it was last read. */
  let seen: { session: string; prompts: string[] } | undefined;
  /** One message after the other, also when two come quickly. */
  let chain: Promise<void> = Promise.resolve();

  /** Asked at each message, so a changed setting counts at once; the place of the file only once. */
  const isOn = async (port: RequestsPort): Promise<boolean> => {
    config ??= (await port.step({ step: "where" })).config;
    const on = config !== undefined && takesRequests(await port.readFile(config).catch(() => ""));
    // That step also erases what was kept.
    if (wasOn && !on) await port.step({ step: "where" });
    wasOn = on;
    return on;
  };

  /** What the person had read when they wrote `prompt`, and what they took back since the last one. */
  const look = async (port: RequestsPort, prompt: string) => {
    if (!(await isOn(port))) return null;
    const [session, messages] = await Promise.all([port.session(), port.messages()]);
    const now = promptsIn(messages);
    if (now.at(-1)?.trim() === prompt.trim()) now.pop();
    const undone = seen?.session === session ? takenBack(seen.prompts, now) : [];
    seen = { session, prompts: now };
    return { answer: answerBefore(messages, prompt), undone };
  };

  const read = async (port: RequestsPort, prompt: string, answer: string): Promise<void> => {
    let next = await port.step({ step: "note", prompt, answer });
    const { noted } = next;
    for (let nth = 0; next.message && nth < MAX_READINGS; nth++) {
      const { message, model, system } = next;
      const said = await port.complete({ model: model!, system, prompt: next.prompt! }).then(
        (result) => (result.isAnswered ? { text: result.text } : { failed: failureOf(result) }),
        () => ({ failed: "error" }),
      );
      next = await port.step({ step: "answer", message, noted, answer, ...said });
    }
  };

  const after = (work: () => Promise<void>): Promise<void> => {
    chain = chain.then(work).catch(() => {});
    return chain;
  };

  return {
    /** The person sent `prompt`. Never awaited by the turn, and every failure is silent. */
    submitted: (port: RequestsPort, prompt: Prompt): Promise<void> => {
      if (!typedHere(prompt)) return chain;
      // Now, not when its turn comes.
      const before = look(port, prompt.text).catch(() => null);
      return after(async () => {
        const found = await before;
        if (!found) return;
        if (found.undone.length) await port.step({ step: "undo", prompts: found.undone });
        await read(port, prompt.text, found.answer);
        // It stands there by now; one that still waits behind a run does not, and cannot be undone yet.
        const [session, messages] = await Promise.all([port.session(), port.messages()]);
        const prompts = promptsIn(messages);
        if (seen?.session === session && prompts.length > seen.prompts.length)
          seen = { session, prompts };
      });
    },
  };
};
