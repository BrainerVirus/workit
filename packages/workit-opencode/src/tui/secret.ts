// The hidden field in OpenCode's terminal app (docs/specs/secret-field.md).
// The app's prompt dialog cannot hide its text, so this one draws a dot for each
// character and keeps the text to itself. It takes every key while it is open:
// what is typed must not reach the message box behind it.
import { thisMachine } from "@workit-dev/core/src/secret/machine";
import type { SECRET_RPC } from "../secret-rpc";

type Words = Record<
  "name" | "asker" | "why" | "only" | "place" | "promise" | "decline" | "run",
  string
> & { command: string[] };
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
  readonly renderer: { readonly keyInput: Keys };
  readonly theme: { readonly text: Record<"base", unknown> & Record<string, unknown> };
  readonly client: {
    rpc(definition: typeof SECRET_RPC): {
      take(input: object, options?: object): Promise<{ key?: string; words?: Words }>;
      answer(input: object, options?: object): Promise<unknown>;
    };
  };
  readonly data: {
    listen(
      fn: (event: { details: { type: string; data?: unknown; location?: unknown } }) => void,
    ): () => void;
  };
  readonly ui: {
    readonly dialog: { show(render: () => unknown, onClose?: () => void): void; clear(): void };
    readonly router: { current(): { readonly sessionID?: string } };
  };
}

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
    const { BoxRenderable, TextRenderable } = await import("@opentui/core");
    let value = "";
    let field: Text | null = null;
    const draw = (): void => {
      if (field) field.content = `> ${"•".repeat(Array.from(value).length)}▏`;
    };
    const end = (answer?: string): void => {
      if (shown?.id !== id) return;
      shown = null;
      keyInput.off("keypress", onKey);
      keyInput.off("paste", onPaste);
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
      if (name === "backspace") value = Array.from(value).slice(0, -1).join("");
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
    shown = { id, close: () => end() };
    context.ui.dialog.show(
      () => {
        const { renderer } = context as unknown as { renderer: unknown };
        const box = new BoxRenderable(renderer, { flexDirection: "column", padding: 1, gap: 1 });
        const line = (content: string): Text => {
          const text = new TextRenderable(renderer, {
            content,
            wrapMode: "char",
            fg: context.theme.text.base,
          });
          box.add(text);
          return text;
        };
        line(`${words.name}\n${words.asker}: ${words.why}`);
        line(`${words.only}\n\n  ${words.command.join("\n  ")}\n\n${words.place}`);
        field = line("");
        line(`${words.promise}\nEnter: ${words.run}   Esc: ${words.decline}`);
        draw();
        return box;
      },
      () => end(),
    );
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
