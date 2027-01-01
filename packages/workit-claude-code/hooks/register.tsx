// Workit's Claude Code mod: the sessions pane, a thin client of
// `workit sessions list --json` run through this plugin's own bin/workit; the
// catch-up above the prompt when the person is back (docs/specs/catch-up.md); and
// what a compaction has to keep, without a word on the screen.
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { SessionsSnapshot } from "../types";
import { bigBand, CATCH_UP, smallBand, wholeCatchUp } from "./catch-up-band";
import { createBandFlow, type BandPort } from "./catch-up-flow";
import { MIN_ROWS, roomOf, type BandData } from "./catch-up-view";
import { parseSessions, sessionLine } from "./sessions-view";

const PANE = "wk-sessions";
const COMMAND = "wk-sessions";
/** The names up to 5.0.1: they still work, and no menu lists them. */
const OLD_COMMAND = "workit-sessions";
const OLD_CATCH_UP = "workit-catch-up";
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

/** Asks the plugin's own process, with an event of our own. */
const askHook = async ($: EngineInterface, event: string, payload: object): Promise<unknown> => {
  const env = await $.process.hookEnv();
  const bin = `${env.CLAUDE_PLUGIN_ROOT}/bin`;
  // As hooks.json starts it: where a path begins with a drive, that is Windows, with Node.
  const command = bin.startsWith("/")
    ? ["/bin/sh", `${bin}/start.sh`, "claude-code"]
    : ["node", `${bin}/workit-hook.mjs`];
  const ran = await $.process.run(command, {
    env,
    stdin: JSON.stringify({
      hook_event_name: event,
      session_id: await $.session.id(),
      cwd: await $.session.cwd(),
      ...payload,
    }),
  });
  return JSON.parse(ran.stdout);
};

const catchUp = createBandFlow();
/** What the pane shows; it is read anew each time it opens. */
let whole: BandData | null = null;

const bandPort = ($: EngineInterface): BandPort => ({
  env: () => $.process.hookEnv(),
  session: () => $.session.id(),
  read: (file) => $.fs.read(file),
  write: (file, text) => $.fs.write(file, text),
  ask: (last, why) => askHook($, "WorkitCatchUp", { last, ...(why && { [why]: true }) }),
  log: (text) => $.ui.log(text),
  redraw: () => $.ui.invalidate("ui.render"),
});

const openSessions = async ($: EngineInterface): Promise<{ text?: string }> => {
  await refresh($);
  await $.ui.open({ id: PANE, title: "Workit sessions" });
  return { text: "Workit sessions pane opened." };
};

const openAll = async ($: EngineInterface): Promise<{ text?: string }> => {
  const found = await catchUp.all(bandPort($));
  if (typeof found === "string") return { text: found };
  if (found && "prompt" in found) {
    // After this command: a prompt waits for the end of it.
    $.clock.after(
      10,
      () => void $.prompt.submit({ text: found.prompt, asUser: true }).catch(() => {}),
    );
    return { text: "The catch-up comes as a card." };
  }
  whole = found;
  if (!whole) return { text: "The catch-up could not be read." };
  const { isPlaced } = await $.ui.open({
    id: CATCH_UP,
    title: "Workit",
    focus: true,
    closeOnEscape: true,
  });
  $.ui.invalidate("ui.render");
  return isPlaced ? {} : { text: whole.title };
};

export const register: Register = (on) => {
  on("prompt.submit", async ($, e, next) => {
    catchUp.submitted(bandPort($), e);
    const entered = await next(e);
    if (!("drop" in entered)) void catchUp.entered(bandPort($), e);
    return entered;
  });

  on("turn.complete", async ($, e, next) => {
    if (e.agentId === undefined) void catchUp.turnEnded(bandPort($));
    return next(e);
  });

  // What the summary has to keep goes in here without a word on the screen. The hook of
  // the settings, which the host prints, sees it there and is silent; without it, it asks.
  on("session.compact", async ($, e, next) => {
    if (e.agentId !== undefined) return next(e);
    const asked = await askHook($, "WorkitCompact", {}).catch(() => null);
    const text = (asked as { text?: unknown } | null)?.text;
    return next(
      typeof text === "string"
        ? { ...e, instructions: [e.instructions, text].filter(Boolean).join("\n\n") }
        : e,
    );
  });

  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: "Show this machine's Workit sessions in a pane",
    });
    await $.command.register({
      name: CATCH_UP,
      description: "Show the whole Workit catch-up in a pane",
      immediate: true,
    });
    for (const old of [
      { name: OLD_COMMAND, description: `Now /${COMMAND}` },
      { name: OLD_CATCH_UP, description: `Now /${CATCH_UP}`, immediate: true as const },
    ])
      await $.command.register({ ...old, isHidden: true }).catch(() => {});
    return next(e);
  });

  on("command.run", { command: COMMAND }, ($) => openSessions($));
  on("command.run", { command: OLD_COMMAND }, ($) => openSessions($));

  on("command.run", { command: CATCH_UP }, ($) => openAll($));
  on("command.run", { command: OLD_CATCH_UP }, ($) => openAll($));

  on("ui.render", { component: "Pane", requestId: CATCH_UP }, ($, e, next) =>
    whole ? wholeCatchUp({ ui: $.ui.resolve(e), data: whole }) : next(e),
  );

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const { hasSurvey, isCollapsed, maxRows, view } = e.props;
    const rows = roomOf(maxRows, e.viewport?.rows);
    const isOurs = !hasSurvey && view?.agentId === undefined;
    catchUp.seen(isOurs && isCollapsed === false && rows >= MIN_ROWS);
    const band = isOurs ? catchUp.of(await $.session.id()) : null;
    if (!band) return next(e);
    const { data, isSmall } = band;
    const ui = $.ui.resolve(e);
    const resize = (small: boolean) => () => catchUp.resize(bandPort($), small);
    return isSmall || rows < MIN_ROWS
      ? smallBand({ ui, data, onOpen: resize(false) })
      : bigBand({
          ui,
          data,
          rows,
          columns: e.props.bodyColumns,
          onSmall: resize(true),
          onAll: () => openAll($),
        });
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
