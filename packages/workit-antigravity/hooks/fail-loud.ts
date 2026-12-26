// Fail-loud handler for Antigravity hooks when Node is below floor or runtime fails.
// Outputs strict protojson (`injectSteps` on SessionStart/PreInvocation, `{}` elsewhere).
import { handleBelowFloor } from "@workit-dev/core/src/core/node-resolve.mjs";
import { recordHookFailure } from "@workit-dev/core/src/hooks/hook-runs";

const LOUD_EVENTS = new Set(["SessionStart", "PreInvocation"]);

const isLoudEvent = (event: unknown): boolean =>
  typeof event === "string" && LOUD_EVENTS.has(event);

const failedAnswer = (event: unknown, text: string): object => {
  if (!isLoudEvent(event)) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
          metadata: { user_markdown: text },
        },
      },
    ],
  };
};

const recordFailure = (host: string, event: unknown, cause: string): void =>
  recordHookFailure(host, typeof event === "string" ? event : null, cause);

export const answerRuntimeFailure = (host: string, payload: string, error: unknown): void => {
  const reason = `could not run (${error instanceof Error ? error.message : String(error)})`;
  process.stderr.write(`[workit] Antigravity hook unavailable: ${reason}\n`);
  let event: unknown;
  try {
    event = (JSON.parse(payload) as { hookEventName?: unknown }).hookEventName;
  } catch {
    event = undefined;
  }
  recordFailure(host, event, reason);
  process.stdout.write(
    `${JSON.stringify(
      failedAnswer(
        event,
        `Workit hooks are off: the Antigravity hook ${reason}. Branch policy, task context and verifier sessions are off until it runs. Run \`workit install --hosts=antigravity --yes\` and \`workit doctor\`.`,
      ),
    )}\n`,
  );
};

export const belowFloor = async (
  host: string,
  node: { range: string; floor: number[]; found: string },
  script: string,
): Promise<number> => {
  const cause = `needs Node ${node.range}, found ${node.found}`;
  let floorEvent: unknown;
  return handleBelowFloor({
    host: "Antigravity",
    ...node,
    script,
    argv: process.argv.slice(2),
    env: process.env,
    isStart: (event) => {
      floorEvent = event;
      recordFailure(host, event, cause);
      return isLoudEvent(event);
    },
    notice: (text) => failedAnswer(floorEvent, text),
  });
};
