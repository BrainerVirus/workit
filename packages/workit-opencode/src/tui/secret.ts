// The hidden field in OpenCode's terminal app (docs/specs/secret-field.md).
// The app's prompt dialog cannot hide its text, so this one draws a dot for each
// character and keeps the text to itself. It takes every key while it is open:
// what is typed must not reach the message box behind it.
import { thisMachine } from "@workit-dev/core/src/secret/machine";
import { fieldRows, type FieldWords } from "./secret-layout";
import type { SECRET_RPC } from "../secret-rpc";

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

export interface SecretContext {
  readonly renderer: {
    readonly keyInput: Keys;
    readonly width: number;
    readonly height: number;
    on(event: "resize", fn: () => void): unknown;
    off(event: "resize", fn: () => void): unknown;
  };
  readonly theme: { readonly text: Record<"base", unknown> & Record<string, unknown> };
  readonly client: {
    rpc(definition: typeof SECRET_RPC): {
      take(input: object, options?: object): Promise<{ key?: string; words?: FieldWords }>;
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
    readonly router: { current(): { readonly sessionID?: string } };
  };
}

/** The cells of a row in the app's large dialog, and those beside it. */
const WIDTH = 72;
const PADDING = 3;
/** Its padding, and the column that the app keeps free at each side. */
const MARGIN = 8;

export const watchSecrets = (
  context: SecretContext,
  definition: typeof SECRET_RPC,
): (() => void) => {
  const rpc = context.client.rpc(definition);
  const { keyInput } = context.renderer;
  let shown: { id: string; close: () => void } | null = null;

  const open = async (id: string, location: unknown): Promise<void> => {
    shown = { id, close: () => {} };
    const { key, words } = await rpc
      .take({ id, machine: thisMachine() }, { location })
      .catch(() => ({}) as never);
    if (!key || !words) {
      shown = null;
      return;
    }
    // The app's own copy: another one would draw into nothing.
    const { TextRenderable } = await import("@opentui/core");
    let value = "";
    let field: Text | null = null;
    let offset = 0;
    const layout = () => {
      const { width, height } = context.renderer;
      return fieldRows(words, {
        width: Math.min(WIDTH, width - MARGIN),
        height,
        offset,
        typed: Array.from(value).length,
      });
    };
    const draw = (): void => {
      if (field) field.content = layout().rows.join("\n");
    };
    const scroll = (by: number): void => {
      offset = Math.max(0, Math.min(layout().last, offset + by));
    };
    const end = (answer?: string): void => {
      if (shown?.id !== id) return;
      shown = null;
      keyInput.off("keypress", onKey);
      keyInput.off("paste", onPaste);
      context.renderer.off("resize", draw);
      value = "";
      context.ui.dialog.clear();
      void rpc
        .answer({ id, key, ...(answer ? { value: answer } : {}) }, { location })
        .catch(() => {});
    };
    const onKey = (pressed: Key): void => {
      pressed.preventDefault();
      pressed.stopPropagation();
      const { name, sequence, ctrl, meta } = pressed;
      if (name === "escape" || (ctrl && name === "c")) return end();
      if (name === "return" || name === "enter") return value ? end(value) : undefined;
      if (name === "up" || name === "down") scroll(name === "up" ? -1 : 1);
      else if (name === "pageup" || name === "pagedown")
        scroll((name === "pageup" ? -1 : 1) * layout().view);
      else if (name === "backspace") value = Array.from(value).slice(0, -1).join("");
      else if (ctrl && name === "u") value = "";
      else if (!ctrl && !meta && !/^\p{Cc}/u.test(sequence)) value += sequence;
      draw();
    };
    const onPaste = (paste: Paste): void => {
      paste.preventDefault();
      value += (paste.text ?? new TextDecoder().decode(paste.bytes)).replace(/[\r\n]+$/u, "");
      draw();
    };
    keyInput.prependListener("keypress", onKey);
    keyInput.prependListener("paste", onPaste);
    context.renderer.on("resize", draw);
    shown = { id, close: () => end() };
    context.ui.dialog.show(
      () => {
        const text = new TextRenderable(context.renderer, {
          content: layout().rows.join("\n"),
          wrapMode: "none",
          fg: context.theme.text.base,
          paddingLeft: PADDING,
          paddingRight: PADDING,
        });
        field = text;
        return text;
      },
      () => end(),
    );
    // In the middle there is room above and below; the default place is a quarter down.
    context.ui.dialog.set({ size: "large", centered: true });
  };

  return context.data.listen(({ details }) => {
    const data = details.data as { id: string; sessions?: string[]; anywhere?: boolean };
    if (details.type === "rpc.workit-secret.over" && data.id === shown?.id) shown.close();
    if (details.type !== "rpc.workit-secret.asked" || shown) return;
    const { sessionID } = context.ui.router.current();
    if (data.anywhere || (sessionID && data.sessions?.includes(sessionID)))
      void open(data.id, details.location);
  });
};
