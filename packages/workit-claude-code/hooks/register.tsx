// Workit's Claude Code mod: the sessions pane, a thin client of
// `workit sessions list --json` run through this plugin's own bin/workit, and
// the small model that takes down what the person asks for
// (docs/specs/requests.md): only a mod can call one beside the session.
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { SessionsSnapshot } from "../types";
import {
  answerBefore,
  configFile,
  failureOf,
  parseSessions,
  sessionLine,
  takesRequests,
  typedHere,
} from "./sessions-view";

const PANE = "workit-sessions";
const COMMAND = "workit-sessions";
const snapshot = atom(
  { plugin: "workit", key: "sessions" } as const,
  { rows: [], error: null },
  {
    shape: "sessions-1",
  },
);

const refresh = async ($: EngineInterface): Promise<void> => {
  const env = await $.process.hookEnv();
  const bin = `${env.CLAUDE_PLUGIN_ROOT}/bin/workit`;
  let next: SessionsSnapshot;
  try {
    const ran = await $.process.run([bin, "sessions", "list", "--json"], { env });
    next = parseSessions(ran.exitCode, ran.stdout);
  } catch (error) {
    next = { rows: [], error: `workit sessions list did not run: ${String(error)}` };
  }
  await update($, snapshot, () => next);
};

const requestsOn = async ($: EngineInterface): Promise<boolean> => {
  const file = configFile({
    WORKIT_CONFIG: await $.env.get("WORKIT_CONFIG"),
    WORKIT_CONFIG_DIR: await $.env.get("WORKIT_CONFIG_DIR"),
    XDG_CONFIG_HOME: await $.env.get("XDG_CONFIG_HOME"),
    HOME: await $.env.get("HOME"),
    USERPROFILE: await $.env.get("USERPROFILE"),
    APPDATA: await $.env.get("APPDATA"),
  });
  return file !== null && takesRequests(await $.fs.read(file));
};

type Reading = { message?: string; model?: string; system?: string; prompt?: string };

const MAX_READINGS = 10;

/** Keeps the message, then reads what waits, the oldest first. */
const takeDown = async ($: EngineInterface, prompt: string): Promise<void> => {
  if (!(await requestsOn($))) return;
  const env = await $.process.hookEnv();
  const session = {
    hook_event_name: "WorkitRequests",
    session_id: await $.session.id(),
    cwd: await $.session.cwd(),
    model: await $.session.model(),
  };
  const step = async (payload: Record<string, unknown>): Promise<Reading> => {
    const ran = await $.process.run(["node", `${env.CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs`], {
      env,
      stdin: JSON.stringify({ ...session, ...payload }),
    });
    return JSON.parse(ran.stdout) as Reading;
  };
  const answer = answerBefore(await $.session.messages(), prompt);
  let next = await step({ step: "note", prompt, answer });
  for (let nth = 0; next.message && nth < MAX_READINGS; nth++) {
    let said: Record<string, unknown>;
    try {
      const result = await $.model.complete({
        model: next.model!,
        system: next.system,
        prompt: next.prompt!,
        maxTokens: 1024,
        timeoutMs: 30_000,
      });
      said = result.isAnswered ? { text: result.text } : { failed: failureOf(result) };
    } catch {
      said = { failed: "error" };
    }
    next = await step({ step: "answer", message: next.message, answer, ...said });
  }
};

/** One message after the other, also when two come quickly. */
let reading: Promise<void> = Promise.resolve();

export const register: Register = (on) => {
  on("prompt.submit", async ($, e, next) => {
    const entered = await next(e);
    if (typedHere(e) && !("drop" in entered))
      // Never awaited: the turn goes on. Every failure is silent.
      reading = reading.then(() => takeDown($, e.text)).catch(() => {});
    return entered;
  });

  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: "Show this machine's Workit sessions in a pane",
    });
    return next(e);
  });

  on("command.run", { command: COMMAND }, async ($) => {
    await refresh($);
    await $.ui.open({ id: PANE, title: "Workit sessions" });
    return { text: "Workit sessions pane opened." };
  });

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e);
    const { rows, error } = await read($, snapshot);
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 5);
    const now = Date.now();

    return (
      <Box flexDirection="column">
        <Button key="refresh" onPress={() => refresh($)}>
          Refresh
        </Button>
        {error !== null && <Text color="red">{error}</Text>}
        {error === null && rows.length === 0 && <Text dimColor>No Workit sessions.</Text>}
        {rows.slice(0, room).map((row) => (
          <Text dimColor={row.isSubagent}>{sessionLine(row, now)}</Text>
        ))}
      </Box>
    );
  });
};
