// The catch-up as data for the panel in OpenCode Desktop (`gui-experimental/`).
// It travels in the message's `metadata`, which the model does not get, beside
// the text that every other surface shows. All words come from here or from the
// core and none from the panel's files: the app asks the person again after each
// change of those. The panel asks back through an RPC: for what is open now,
// when the person wants it, and for the newest of what it shows when an event of
// the same RPC says that a turn ended or an open item changed. The app's own word
// on a session (`busy`) is no sign for that: it stays true while a subagent runs.
import { readCatchUp } from "@workit-dev/core/src/catch-up";
import { watchNeeds } from "@workit-dev/core/src/catch-up-changes";
import { runningChecks } from "@workit-dev/core/src/catch-up-checks";
import {
  deedsFor,
  type BarMemory,
  personTabs,
  type PanelDeed,
  type PersonRequest,
  type PersonTabs,
  type QuotedWords,
} from "@workit-dev/core/src/catch-up-tabs";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import { forgetNote, type Overview } from "@workit-dev/core/hooks";
import { leaveToPerson } from "@workit-dev/core/src/hooks/needs-you";
import {
  laterRow,
  readAsks,
  reopenAsk,
  settleAsk,
  type OpenAsk,
} from "@workit-dev/core/src/needs-you";

/** Raise it only for data the shipped panel cannot draw: it shows nothing for a version it does not know. */
const PANEL_VERSION = 2;

const EN = {
  small: "Make small",
  open: "Open",
  pause: "Stop here",
  resume: "Go on",
  reply: "Reply",
  takeBack: "Take back",
  settled: "Already answered elsewhere",
  held: "Should be in your message. To take it back, remove its card there",
  elsewhere: "In your message in another window",
  copy: "Copy",
  comment: "Add an optional comment…",
  attach: "Add to the message",
  mine: "My reply",
  yours: "Your reply",
  edit: "Edit",
  quoted: "In your message",
  more: "Show more",
  less: "Show less",
  chat: "Open its chat",
  unsaved: "Workit could not save that. Nothing changed.",
  refused: "The message box does not take it now. Your words stay here",
  waiting: "Another answer waits in the queue",
};
type PanelWords = typeof EN;
const WORDS: Readonly<Record<string, PanelWords>> = {
  es: {
    small: "Hacer más pequeño",
    open: "Abrir",
    pause: "Detener aquí",
    resume: "Continuar",
    reply: "Responder",
    takeBack: "Quitar",
    settled: "Ya se respondió en otra parte",
    held: "Debería estar en tu mensaje. Para quitarlo, saca allí su tarjeta",
    elsewhere: "Está en tu mensaje en otra ventana",
    copy: "Copiar",
    comment: "Agrega un comentario opcional…",
    attach: "Agregar al mensaje",
    mine: "Mi respuesta",
    yours: "Tu respuesta",
    edit: "Editar",
    quoted: "En tu mensaje",
    more: "Mostrar más",
    less: "Mostrar menos",
    chat: "Abrir su chat",
    unsaved: "Workit no pudo guardarlo. Nada cambió.",
    refused: "El mensaje no lo acepta ahora. Tus palabras quedan aquí",
    waiting: "Otra respuesta espera en la cola",
  },
  pt: {
    small: "Deixar menor",
    open: "Abrir",
    pause: "Parar aqui",
    resume: "Continuar",
    reply: "Responder",
    takeBack: "Retirar",
    settled: "Já foi respondido em outro lugar",
    held: "Deve estar na sua mensagem. Para retirar, remova o cartão lá",
    elsewhere: "Está na sua mensagem em outra janela",
    copy: "Copiar",
    comment: "Adicione um comentário opcional…",
    attach: "Adicionar à mensagem",
    mine: "Minha resposta",
    yours: "Sua resposta",
    edit: "Editar",
    quoted: "Na sua mensagem",
    more: "Mostrar mais",
    less: "Mostrar menos",
    chat: "Abrir a conversa dele",
    unsaved: "O Workit não conseguiu salvar. Nada mudou.",
    refused: "A mensagem não aceita isso agora. Suas palavras ficam aqui",
    waiting: "Outra resposta espera na fila",
  },
};

/** Where a card in the message comes from. */
const ORIGIN = { from: "Workit" };

export type PanelData = {
  workitCatchUp: PersonTabs & { version: number; words: PanelWords & typeof ORIGIN };
};

type Shown = Pick<Overview, "state" | "locale"> & {
  /** What the person asked for, once there is a list of it (issue #1367): its tab comes with it. */
  requests?: readonly PersonRequest[];
  /** The session whose panel it is, and since when the person said that they are away. */
  here?: string;
  gone?: Gone;
  /** What this session's small bar was sent last. */
  memory?: BarMemory;
  /** What the person quoted in the turn that goes on, by item. */
  quoted?: ReadonlyMap<string, QuotedWords>;
};
/** What `workit away` says; the caller reads it. */
type Gone = { since: string; until: string | null } | null;

/** What the message carries for the panel; undefined when that would be too much. */
export const panelData = (
  root: string,
  { state, locale, requests, here, gone, memory, quoted }: Shown,
): PanelData | undefined => {
  const tabs = personTabs(root, state, { locale, requests, here, gone, memory, quoted });
  if (!tabs) return undefined;
  const words = { ...(WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? EN), ...ORIGIN };
  return { workitCatchUp: { version: PANEL_VERSION, words, ...tabs } };
};

export const PANEL_RPC = {
  id: "workit",
  methods: {
    catchUp: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, left: { type: "boolean" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    /**
     * What a click of the person writes about one item, by its whole id: it is still open, it is done, or
     * they do it later themselves. Only what the panel of this very session offers at that moment. `undo`:
     * what such a click closed, and nothing else, waits again.
     */
    mark: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          // No pattern: the host refuses every call of a schema that has one.
          item: { type: "string" },
          how: { enum: ["open", "done", "later", "undo"] },
        },
        required: ["sessionID", "item", "how"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { saved: { type: "boolean" } },
        required: ["saved"],
        additionalProperties: false,
      },
    },
  },
  events: {
    /**
     * Something in the panels of `sessionIDs` may be new; the turn of those in
     * `ended` is over. `at` tells one event from the next: several windows get it.
     */
    changed: {
      schema: {
        type: "object",
        properties: {
          at: { type: "number" },
          sessionIDs: { type: "array", items: { type: "string" } },
          ended: { type: "array", items: { type: "string" } },
        },
        required: ["at", "sessionIDs", "ended"],
        additionalProperties: false,
      },
    },
  },
} as const;

export type PanelChange = { at: number; sessionIDs: string[]; ended: string[] };

/** What comes within this time after a change is told together with it. */
const GATHER_MS = 1000;

/** Gathers what changed in the panels of `root` and tells it once; at rest it does nothing. */
export const createPanelChanges = (
  root: string,
  /** The sessions whose panel was asked for: an open item may show in any of them. */
  sessions: () => Iterable<string>,
  emit: (change: PanelChange) => Promise<unknown>,
  gatherMs = GATHER_MS,
) => {
  const changed = new Set<string>();
  const ended = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    timer = null;
    const change = { at: Date.now(), sessionIDs: [...changed], ended: [...ended] };
    changed.clear();
    ended.clear();
    // Nobody hears it: the panel asks when it is opened.
    void emit(change).catch(() => undefined);
  };
  const tell = (ids: Iterable<string>): void => {
    for (const id of ids) changed.add(id);
    if (changed.size > 0) timer ??= setTimeout(flush, gatherMs);
  };
  const watch = () => watchNeeds(root, () => tell(sessions()));
  let watcher = watch();
  return {
    /** A run in the family of `sessionID` is over; `own`: its own and not a subagent's. */
    runEnded: (sessionID: string, own: boolean): void => {
      // A repository gets its ledger with the first row.
      watcher ??= watch();
      if (own) ended.add(sessionID);
      tell([sessionID]);
    },
    /** Something that every panel shows is another one. */
    all: (): void => tell(sessions()),
    close: (): void => {
      watcher?.close();
      if (timer) clearTimeout(timer);
    },
  };
};

type Away = NonNullable<Overview["state"]["away"]>;

/** What the panels of this repository show, and what the window part asks about them. */
export const createPanels = (root: string, gone: () => Gone = () => null) => {
  /** The absence that each session's panel tells of; null: it was asked for without one. */
  const shown = new Map<string, { away: Away | null; view: Overview["state"]["view"] }>();
  const bars = new Map<string, BarMemory>();
  /** The person's words under what they quoted, by session and item: here alone, until the turn is over. */
  const quotes = new Map<string, Map<string, QuotedWords>>();
  /** `isFresh`: a new panel, whose bar begins again, but for what is new. */
  const bar = (sessionID: string, isFresh: boolean): BarMemory => {
    const last = bars.get(sessionID);
    const memory = last && !isFresh ? last : { seen: last?.seen ?? null, bar: new Set<string>() };
    bars.set(sessionID, memory);
    return memory;
  };
  const read = (sessionID: string, last?: { away: Away | null; view: Overview["state"]["view"] }) =>
    readCatchUp(root, {
      session: last?.view === "repository" ? null : sessionID,
      here: sessionID,
      env: process.env,
      running: runningChecks,
      ...(last?.away ? { left: Date.parse(last.away.from) } : {}),
    });
  return {
    sessions: () => shown.keys(),
    bar,
    /** A message with these quotes arrived; whether there is something to show. */
    quoted: (
      sessionID: string,
      found: readonly { ask: OpenAsk; words: string; isAnswer: boolean }[],
    ) => {
      if (!found.length) return false;
      const own = quotes.get(sessionID) ?? new Map<string, QuotedWords>();
      for (const { ask, words, isAnswer } of found) own.set(ask.item, { words, isAnswer });
      quotes.set(sessionID, own);
      return true;
    },
    quotes: (sessionID: string) => quotes.get(sessionID),
    /** The turn that read them ended, or they were taken back; whether there were some. */
    turnOver: (sessionID: string): boolean => quotes.delete(sessionID),
    /** The message with it was sent. */
    sent: (sessionID: string, { state: { away, view } }: Pick<Overview, "state">): void =>
      void shown.set(sessionID, { away, view }),
    /**
     * `left`: the newest of the one that is there, with what is new since the same
     * absence; otherwise, and when none is known here, all of now. Empty when it cannot be told.
     */
    answer: (input: unknown): PanelData | Record<string, never> => {
      const { sessionID, left } = input as { sessionID: string; left?: boolean };
      const last = left ? shown.get(sessionID) : undefined;
      const found = read(sessionID, last);
      if (!found.ok) return {};
      const state = last ? { ...found.value, away: last.away } : found.value;
      if (!last) shown.set(sessionID, { away: state.away, view: state.view });
      return (
        panelData(root, {
          state,
          locale: configuredLocale(),
          here: sessionID,
          gone: gone(),
          memory: bar(sessionID, !last),
          quoted: quotes.get(sessionID),
        }) ?? {}
      );
    },
    /** As `--reopen`, `--done` and `--user-does` do; false: the panel offers that for this item no more, or it cannot be written. */
    mark: (input: unknown): { saved: boolean } => {
      const { sessionID, item, how } = input as { sessionID: string; item: string; how: PanelDeed };
      const last = shown.get(sessionID);
      if (!last) return { saved: false };
      const offered = (): OpenAsk | undefined => {
        if (how === "undo") {
          const asks = readAsks(root, sessionID);
          const closed = asks.ok ? [...asks.value.done, ...asks.value.theirs] : [];
          return closed.find((ask) => ask.item === item && ask.clicked);
        }
        const found = read(sessionID, last);
        const deeds = found.ok ? deedsFor(found.value, sessionID, item) : null;
        return deeds?.hows.includes(how) ? deeds.ask : undefined;
      };
      const ask = offered();
      if (!ask) return { saved: false };
      const actor = { host: "opencode", session: sessionID, agentId: null };
      const opens = how === "open" || how === "undo";
      const written = opens
        ? reopenAsk(root, actor, ask)
        : how === "later"
          ? leaveToPerson(root, actor, ask, null, laterRow(ask))
          : settleAsk(root, actor, ask, "click");
      // The agent took it for closed: at the next message it hears of all that is open.
      if (written.ok && opens)
        forgetNote({
          host: "opencode",
          cwd: root,
          session: { id: sessionID, agentId: null, agentType: null, parentId: null },
          permissionMode: null,
          transcriptPath: null,
          event: { kind: "context.turn" },
        });
      return { saved: written.ok };
    },
  };
};
