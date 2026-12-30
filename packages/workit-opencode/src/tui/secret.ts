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

/** The one question of this terminal, and what its end does. */
type Shown = { readonly id: string; over: () => void; close: () => void };

/** Shows the line, and then the field, when a session asks for a secret. Returns what stops it. */
export const watchSecrets = (context: SecretContext, load = loadDrawing): (() => void) => {
  const rpc = context.client.rpc(SECRET_RPC);
  const { keyInput } = context.renderer;
  let shown: Shown | null = null;

  /** Shows the line until the person presses the chord, or `drop` is called; every other key is left alone. */
  const invite = (drawing: Drawing, line: string, opened: () => void): (() => void) => {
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
        new drawing.TextRenderable(context.renderer, {
          content: line,
          fg: context.theme.text.base,
        }),
    });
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
  ): void => {
    let value = "";
    let note = "";
    let field: Text | null = null;
    let offset = 0;
    let isOver = false;
    const width = (): number => Math.min(WIDTH, context.renderer.width - MARGIN);
    const layout = () =>
      fieldRows(words, {
        width: width(),
        height: context.renderer.height,
        offset,
        typed: Array.from(value).length,
        note,
      });
    const draw = (): void => {
      if (field) field.content = (isOver ? prose(words.late, width()) : layout().rows).join("\n");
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
      if (!isOver) reply(answer);
    };
    const onKey = (pressed: Key): void => {
      pressed.preventDefault();
      pressed.stopPropagation();
      const { name, sequence, ctrl, meta } = pressed;
      if (name === "escape" || (ctrl && name === "c")) return end();
      if (name === "return" || name === "enter") {
        if (value || isOver) end(value);
        return;
      }
      if (isOver) return;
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
      if (isOver) return;
      const text = (paste.text ?? new TextDecoder().decode(paste.bytes)).replace(/[\r\n]+$/u, "");
      note = hasControl(text) ? words.odd : "";
      if (!note) value += text;
      draw();
    };
    keyInput.prependListener("keypress", onKey);
    keyInput.prependListener("paste", onPaste);
    context.renderer.on("resize", draw);
    mine.close = () => end();
    // Closed at once, the rest of what they type would go into the message box, and to the model.
    mine.over = () => {
      if (isOver) return;
      isOver = true;
      if (!value) return end();
      value = "";
      draw();
    };
    context.ui.dialog.show(
      () => {
        field = new drawing.TextRenderable(context.renderer, {
          content: layout().rows.join("\n"),
          wrapMode: "none",
          fg: context.theme.text.base,
          paddingLeft: PADDING,
          paddingRight: PADDING,
        });
        return field;
      },
      () => end(),
    );
    // In the middle there is room above and below; the default place is a quarter down.
    context.ui.dialog.set({ size: "large", centered: true });
  };

  const open = async (id: string, location: unknown): Promise<void> => {
    const drop = (): void => {
      shown = null;
    };
    const mine: Shown = { id, over: drop, close: drop };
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
    const uninvite = invite(drawing, words.invite, () => {
      const isOpen = rpc.open({ id, key }, { location }).then(
        (answer) => answer.open,
        () => false,
      );
      // Without a wait for the answer: the first keys of the value would go into the message box.
      showField(drawing, mine, words, reply);
      void isOpen.then((is) => is || mine.over());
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
    if (details.type !== "rpc.workit-secret.asked" || shown) return;
    const { sessionID } = context.ui.router.current();
    if (data.anywhere || (sessionID && data.sessions?.includes(sessionID)))
      void open(data.id, details.location);
  });
  return () => {
    stop();
    shown?.close();
  };
};
