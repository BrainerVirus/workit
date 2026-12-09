// The Workit sessions pane: a Claude Code mod, a thin client of
// `workit sessions list --json` run through this plugin's own bin/workit.
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { SessionsSnapshot } from "../types";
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

export const register: Register = (on) => {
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
