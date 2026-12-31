// The hidden field in OpenCode's terminal app (docs/specs/secret-field.md).
// The app's prompt dialog cannot hide its text, so this one draws a dot for each
// character and keeps the text to itself. A question first shows one line above
// the message box, which takes no key: a field that opened by itself would take
// the rest of a sentence, and its Enter would run the command. Only Ctrl with
// OPEN_KEY opens it, and from there on it takes every key until it closes.
import { hasControl, OPEN_KEY, thisMachine } from "@workit-dev/core/src/core/secret/questions";
import type { SecretWords } from "@workit-dev/core/src/core/secret/words";
import { SECRET_RPC } from "../secret-rpc";
import { fieldRows, prose } from "./secret-layout";

type Key = {
  readonly name: string;
  readonly sequence: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  preventDefault(): void;
  stopPropagation(): void;
};
type Paste = { readonly bytes?: Uint8Array; readonly text?: string; preventDefault(): void };
type Keys = {
  prependListener(event: "keypress", fn: (key: Key) => void): void;
  prependListener(event: "paste", fn: (paste: Paste) => void): void;
  off(event: "keypress" | "paste", fn: unknown): void;
};
type Text = { content: string };
/** The part of the terminal app's drawing library that the field uses. */
type Drawing = { TextRenderable: new (renderer: unknown, options: object) => Text };

export interface SecretContext {
  readonly renderer: {
    readonly keyInput: Keys;
    readonly width: number;
    readonly height: number;
    on(event: "resize", fn: () => void): unknown;
    off(event: "resize", fn: () => void): unknown;
  };
  readonly theme: { readonly text: { readonly base: unknown } };
  readonly client: {
    rpc(definition: typeof SECRET_RPC): {
      take(input: object, options?: object): Promise<{ key?: string; words?: SecretWords }>;
      open(input: object, options?: object): Promise<{ open: boolean }>;
      answer(input: object, options?: object): Promise<unknown>;
    };
  };
  readonly data: {
    listen(
      fn: (event: { details: { type: string; data?: unknown; location?: unknown } }) => void,
    ): () => void;
  };
  readonly ui: {
    readonly dialog: {
      show(render: () => unknown, onClose?: () => void): void;
      set(options: object): void;
      clear(): void;
    };
    slot(claim: {
      readonly append: "session.composer.top" | "home.footer";
      readonly render: () => unknown;
    }): () => void;
    readonly router: { current(): { readonly sessionID?: string } };
  };
}

/**
 * The name of the app's drawing library, which scripts/build.ts writes here: the app hands its own
 * copy to a plugin that imports it by name. Another copy would draw into nothing, so it is no
 * dependency.
 */
declare const HOST_DRAWING: string;
const loadDrawing = (): Promise<Drawing> => import(HOST_DRAWING) as Promise<Drawing>;

/** The cells of a row in the app's large dialog, and those beside it. */
const WIDTH = 72;
const PADDING = 3;
/** Its padding, and the column that the app keeps free at each side. */
const MARGIN = 8;

/** The one question of this terminal, what its end does, and what draws it again. */
type Shown = { readonly id: string; over: () => void; close: () => void; draw: () => void };
/** The app gives the focus back to the message box first, so that it is back there after the field too. */
const BACK_MS = 20;

/** Shows the line, and then the field, when a session asks for a secret. Returns what stops it. */
export const watchSecrets = (context: SecretContext, load = loadDrawing): (() => void) => {
  const rpc = context.client.rpc(SECRET_RPC);
  const { keyInput } = context.renderer;
  let shown: Shown | null = null;
  /** The last question that came while another one was shown. */
  let waiting: (() => void) | null = null;
  /** The place of `shown` is free: the one that waited gets it. */
  const free = (): void => {
    const next = waiting;
    [shown, waiting] = [null, null];
    next?.();
  };

  /** Shows the line until the person presses the chord, or `drop` is called; every other key is left alone. */
  const invite = (
    drawing: Drawing,
    words: SecretWords,
    mine: Shown,
    opened: () => void,
  ): (() => void) => {
    let line: Text | null = null;
    const text = (): string => words.invite + (waiting ? ` (${words.more})` : "");
    const onKey = (pressed: Key): void => {
      if (!pressed.ctrl || pressed.meta || pressed.name !== OPEN_KEY) return;
      pressed.preventDefault();
      pressed.stopPropagation();
      drop();
      opened();
    };
    const release = context.ui.slot({
      append: context.ui.router.current().sessionID ? "session.composer.top" : "home.footer",
      render: () =>
        (line = new drawing.TextRenderable(context.renderer, {
          content: text(),
          fg: context.theme.text.base,
        })),
    });
    mine.draw = () => {
      if (line) line.content = text();
    };
    const drop = (): void => {
      keyInput.off("keypress", onKey);
      release();
    };
    keyInput.prependListener("keypress", onKey);
    return drop;
  };

  /** Draws the field; from here on every key and paste is its own. */
  const showField = (
    drawing: Drawing,
    mine: Shown,
    words: SecretWords,
    reply: (answer?: string) => void,
  ): (() => void) => {
    let value = "";
    let note = "";
    let field: Text | null = null;
    let offset = 0;
    /** What stands there once the question is over. */
    let over = "";
    const width = (): number => Math.min(WIDTH, context.renderer.width - MARGIN);
    const title = (): string => (waiting ? `${words.title} · ${words.more}` : words.title);
    const layout = () =>
      fieldRows(
        { ...words, title: title() },
        {
          width: width(),
          height: context.renderer.height,
          offset,
          typed: Array.from(value).length,
          note,
        },
      );
    const draw = (): void => {
      if (!field) return;
      const rows = over
        ? prose(over + (waiting ? ` (${words.more})` : ""), width())
        : layout().rows;
      field.content = rows.join("\n");
    };
    const scroll = (by: number): void => {
      offset = Math.max(0, Math.min(layout().last, offset + by));
    };
    const end = (answer?: string): void => {
      if (shown !== mine) return;
      shown = null;
      keyInput.off("keypress", onKey);
      keyInput.off("paste", onPaste);
      context.renderer.off("resize", draw);
      value = "";
      context.ui.dialog.clear();
      if (!over) reply(answer);
      free();
    };
    const onKey = (pressed: Key): void => {
      pressed.preventDefault();
      pressed.stopPropagation();
      const { name, sequence, ctrl, meta } = pressed;
      if (name === "escape" || (ctrl && name === "c")) return end();
      if (name === "return" || name === "enter") {
        if (value || over) end(value);
        return;
      }
      if (over) return;
      note = "";
      if (name === "up" || name === "down") scroll(name === "up" ? -1 : 1);
      else if (name === "pageup" || name === "pagedown")
        scroll((name === "pageup" ? -1 : 1) * layout().view);
      else if (name === "backspace") value = Array.from(value).slice(0, -1).join("");
      else if (ctrl && name === "u") value = "";
      else if (!ctrl && !meta && !hasControl(sequence)) value += sequence;
      draw();
    };
    const onPaste = (paste: Paste): void => {
      paste.preventDefault();
      if (over) return;
      const text = (paste.text ?? new TextDecoder().decode(paste.bytes)).replace(/[\r\n]+$/u, "");
      note = hasControl(text) ? words.odd : "";
      if (!note) value += text;
      draw();
    };
    keyInput.prependListener("keypress", onKey);
    keyInput.prependListener("paste", onPaste);
    context.renderer.on("resize", draw);
    // Only the person closes an open field, also an empty one. Else what they type next, perhaps the
    // value they went to fetch, would go into the message box, and to the model.
    const hold = (line: string): void => {
      over = line;
      value = "";
      draw();
    };
    mine.draw = draw;
    mine.over = () => {
      if (!over) hold(words.late);
    };
    mine.close = () => {
      if (!over) reply();
      hold(words.refused);
    };
    const show = (): void => {
      context.ui.dialog.show(
        () => {
          field = new drawing.TextRenderable(context.renderer, {
            wrapMode: "none",
            fg: context.theme.text.base,
            paddingLeft: PADDING,
            paddingRight: PADDING,
          });
          draw();
          return field;
        },
        () => {
          // Not by a key: at a click beside it, or for a dialog of the app's own.
          field = null;
          if (shown === mine) setTimeout(() => shown === mine && show(), BACK_MS);
        },
      );
      // In the middle there is room above and below; the default place is a quarter down.
      context.ui.dialog.set({ size: "large", centered: true });
    };
    show();
    return () => hold(words.refused);
  };

  const open = async (id: string, location: unknown): Promise<void> => {
    const drop = (): void => {
      if (shown === mine) free();
    };
    const mine: Shown = { id, over: drop, close: drop, draw: () => {} };
    shown = mine;
    // Loaded first: a question that is taken and cannot be drawn would wait for nobody.
    const drawing = await load().catch(() => null);
    const { key, words } = drawing
      ? await rpc
          .take({ id, machine: thisMachine() }, { location })
          .catch((): { key?: string; words?: SecretWords } => ({}))
      : {};
    // It may be over by now.
    if (shown !== mine) return;
    if (!drawing || !key || !words) return drop();
    const reply = (answer?: string): void =>
      void rpc
        .answer({ id, key, ...(answer ? { value: answer } : {}) }, { location })
        .catch(() => {});
    const uninvite = invite(drawing, words, mine, () => {
      const isOpen = rpc.open({ id, key }, { location }).then(
        (answer) => answer.open,
        () => false,
      );
      // Without a wait for the answer: the first keys of the value would go into the message box.
      const refuse = showField(drawing, mine, words, reply);
      void isOpen.then((is) => is || refuse());
    });
    mine.over = () => {
      uninvite();
      drop();
    };
    mine.close = () => {
      mine.over();
      reply();
    };
  };

  const stop = context.data.listen(({ details }) => {
    const data = details.data as { id: string; sessions?: string[]; anywhere?: boolean };
    if (details.type === "rpc.workit-secret.over" && data.id === shown?.id) shown.over();
    if (details.type !== "rpc.workit-secret.asked" || data.id === shown?.id) return;
    const { sessionID } = context.ui.router.current();
    if (!data.anywhere && !(sessionID && data.sessions?.includes(sessionID))) return;
    const { location } = details;
    if (!shown) return void open(data.id, location);
    waiting = () => void open(data.id, location);
    shown.draw();
    void rpc
      .take({ id: data.id, machine: thisMachine(), busy: true }, { location })
      .catch(() => {});
  });
  return () => {
    stop();
    waiting = null;
    shown?.close();
  };
};
