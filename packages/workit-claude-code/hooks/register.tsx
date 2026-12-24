// Workit's Claude Code mod: the sessions pane, a thin client of
// `workit sessions list --json` run through this plugin's own bin/workit, and
// the small model that takes down what the person asks for
// (docs/specs/requests.md): only a mod can call one beside the session.
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { SessionsSnapshot } from "../types";
import { createRequestsFlow, type Reading, type RequestsPort } from "./requests-flow";
import { parseSessions, sessionLine } from "./sessions-view";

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

const requests = createRequestsFlow();

const requestsPort = ($: EngineInterface): RequestsPort => ({
  step: async (payload) => {
    const env = await $.process.hookEnv();
    const ran = await $.process.run(["node", `${env.CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs`], {
      env,
      stdin: JSON.stringify({
        hook_event_name: "WorkitRequests",
        session_id: await $.session.id(),
        cwd: await $.session.cwd(),
        model: await $.session.model(),
        ...payload,
      }),
    });
    return JSON.parse(ran.stdout) as Reading;
  },
  readFile: (file) => $.fs.read(file),
  messages: () => $.session.messages(),
  complete: (ask) => $.model.complete({ ...ask, maxTokens: 1024, timeoutMs: 30_000 }),
});

export const register: Register = (on) => {
  on("prompt.submit", async ($, e, next) => {
    const entered = await next(e);
    if (!("drop" in entered)) void requests.submitted(requestsPort($), e);
    return entered;
  });

  on("session.load", async ($, e, next) => {
    // An id and rows together are a rewind.
    if (!e.id || !e.messages) return next(e);
    const [session, before] = await Promise.all([$.session.id(), $.session.messages()]);
    const loaded = await next(e);
    if (!loaded.skip)
      void requests.rewound(requestsPort($), session, before, await $.session.messages());
    return loaded;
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
