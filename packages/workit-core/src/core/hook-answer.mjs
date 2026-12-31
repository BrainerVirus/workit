// Whether what a program printed is an answer to a hook. Plain JavaScript without
// dependencies: the Claude Code launcher runs a copy, its bin/hook-answer.mjs
// (test/workit-core/core/native-bin.test.ts holds them equal).

const isObject = (/** @type {unknown} */ value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The event that `payload` tells of, or "". */
const eventOf = (/** @type {string} */ payload) => {
  try {
    const call = JSON.parse(payload);
    return String(call?.hook_event_name ?? call?.hookEventName ?? "");
  } catch {
    return "";
  }
};

/**
 * Whether `text` answers the hook call `payload` with nothing but fields that a hook can give
 * (hooks/hosts/*.ts): one that no host reads would let a guarded call pass.
 * @param {string} text
 * @param {string} payload
 */
export const isHookAnswer = (text, payload) => {
  /** @type {any} */
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    // Plain words, or nothing.
  }
  if (isObject(answer)) {
    const { hookSpecificOutput, decision, reason, systemMessage, overwrite, injectSteps, ...rest } =
      answer;
    if (
      Object.keys(rest).length === 0 &&
      [decision, reason, systemMessage].every((it) => it === undefined || typeof it === "string") &&
      [hookSpecificOutput, overwrite].every((it) => it === undefined || isObject(it)) &&
      (injectSteps === undefined || Array.isArray(injectSteps))
    )
      return true;
  }
  const event = eventOf(payload);
  // Claude Code reads plain words at a compaction, which guards no call; what the plugin's own
  // mod asks has fields of its own.
  return /^(?:Pre|Post)Compact$/.test(event) || (event.startsWith("Workit") && isObject(answer));
};
