// The hidden field for a password or a login code that one command needs, in
// OpenCode Desktop (docs/specs/secret-field.md). It listens, and opens one dialog
// when a session asks: no panel, no button, no command. It holds no words, they
// come with the question from the server part. The app asks the person again
// after each change of a file here, so a test pins the folder's hash.
//
// The app's own `Dialog.PromptAsync` can hide the text too, but it draws the
// command as one text with the rest: a long one pushes the field and both
// buttons out of the window, and what the agent wrote looks like Workit's words.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC = "workit-secret";
const DIALOG = "secret";
/** The command scrolls in a box of this height, so the field and the buttons are always in view. */
const COMMAND = 160;
/** So many seconds without a change of the message box, and the person has stopped writing in it. */
const QUIET = 2;
/** A line break or another control character. */
const isControl = (char) => char < " " || (char >= "\u007f" && char <= "\u009f");

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const changed = ctx.CreateSignal();
  /** The question on the screen: its words, its field, and what its answer goes to. */
  let shown = null;
  /** When the message box last changed. What stands in it is not looked at. */
  let typedAt = 0;
  const onTyped = () => {
    typedAt = Date.now();
  };
  Composer?.TextChanged?.Connect(onTyped);
  Composer?.Submitted?.Connect(onTyped);

  const call = async (directory, method, input) => {
    const answer = await Server.RpcAsync(RPC, method, input, { directory });
    return answer.ok ? (answer.json?.output ?? answer.json) : null;
  };

  /** Takes the question from the screen, with what was typed. */
  const close = () => {
    const last = shown;
    shown = null;
    last?.editor?.SetText("");
    changed.Fire();
    Dialog.Close();
    return last;
  };
  const settle = (value) => {
    if (!shown?.key) return;
    const { directory, id, key, isOver } = close();
    if (isOver) return;
    void call(directory, "answer", { id, key, ...(value ? { value } : {}) }).catch(() => null);
  };
  const run = () => {
    const value = shown?.editor?.Text();
    if (!value && !shown?.isOver) return;
    if (shown.isOver || !Array.from(value).some(isControl)) return settle(value);
    shown.isOdd = true;
    shown.editor.SetText("");
    changed.Fire();
  };

  ctx.AddDialog({
    id: DIALOG,
    onDismiss: () => settle(),
    render: (view) => {
      if (!shown?.editor) return null;
      const { id, words, editor, isOver, isOdd } = shown;
      const small = { size: 12, color: "text-base" };
      return view.Memo("field", `${id}:${editor.Version()}:${changed.Version()}`, () =>
        ui.col({ w: "full", pad: 16, gap: 12 }, [
          // First what is always the same, then who asks, then the agent's words, each under a label.
          ui.col({ w: "full", gap: 2 }, [
            ui.text(words.title, { size: 16, weight: "semibold", color: "text-strong" }),
            ui.text(words.asker, small),
          ]),
          ui.col({ w: "full", gap: 2 }, [
            ui.text(words.nameLabel, small),
            ui.text(words.name, { weight: "semibold", color: "text-strong" }),
            ui.text(words.whyLabel, small),
            ui.text(words.why, { color: "text-strong" }),
          ]),
          ui.col({ w: "full", gap: 6 }, [
            ui.text(words.only, small),
            ui.box(
              {
                key: "command",
                w: "full",
                maxH: COMMAND,
                scrollY: true,
                pad: 10,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
              },
              // In a column: only there does the app wrap it.
              [ui.col({ w: "full" }, [ui.text(words.command, { mono: true, size: 12 })])],
            ),
            ...(words.scroll ? [ui.text(words.scroll, small)] : []),
            ui.text(words.place, small),
          ]),
          ui.field({
            key: "secret",
            w: "full",
            editor,
            secure: true,
            size: "large",
            placeholder: words.placeholder,
            onSubmit: view.Handler(run),
          }),
          isOver || isOdd
            ? ui.text(isOver ? words.late : words.odd, { color: "text-strong" })
            : ui.text(words.promise, small),
          ui.row({ w: "full", gap: 8 }, [
            ui.button({
              key: "decline",
              text: words.decline,
              grow: 1,
              onPress: view.Handler(() => settle()),
            }),
            ui.button({
              key: "run",
              text: words.run,
              grow: 1,
              variant: "primary",
              disabled: editor.Text() === "",
              onPress: view.Handler(run),
            }),
          ]),
        ]),
      );
    },
  });

  Server.OnEvent("rpc.workit-secret.asked").Connect(async (event) => {
    // The app puts the place of a plugin's event into its data (seen in 2.6.7).
    const { id, sessions, anywhere, eventLocation } = event.data ?? {};
    if (shown || (!anywhere && !sessions?.includes(Sessions.Routed()?.id))) return;
    const directory = eventLocation?.directory ?? event.directory;
    // Set before the first wait: this window takes one question at a time.
    const mine = { id, directory };
    shown = mine;
    const question = await call(directory, "take", { id, local: Server.IsLocal() }).catch(
      () => null,
    );
    if (shown !== mine) return;
    if (!question?.key) {
      shown = null;
      return;
    }
    // Not under the hands of a person who writes: the dialog may take the focus from the message box.
    Object.assign(mine, question);
    for (let isAllowed = false; ;) {
      const rest = QUIET - (Date.now() - typedAt) / 1000;
      if (rest > 0) await task.wait(rest);
      else if (isAllowed) break;
      else {
        const may = await call(directory, "open", { id, key: mine.key }).catch(() => null);
        isAllowed = Boolean(may?.open);
        if (!isAllowed && shown === mine) shown = null;
      }
      if (shown !== mine) return;
    }
    // A field of its own for each question: an undo in it brings back no older value.
    mine.editor = ctx.CreateEditor();
    changed.Fire();
    Dialog.Open(DIALOG);
    // The field gets no focus: the person clicks it, so no sentence goes into it by chance.
  });

  Server.OnEvent("rpc.workit-secret.over").Connect((event) => {
    if (!shown || event.data?.id !== shown.id) return;
    // It still waits for the person to stop writing: nothing is on the screen.
    if (!shown.editor) return void (shown = null);
    if (!shown.editor.Text()) return void close();
    // Closed at once, the rest of what they type would go into the message box, and to the model.
    shown.isOver = true;
    shown.editor.SetText("");
    changed.Fire();
  });

  // The catch-up above the message box (catch-up.js): its code loads with the first one.
  let onCatchUp = null;
  Server.OnEvent("rpc.workit-catch-up.changed").Connect((event) => {
    onCatchUp ??= require("./catch-up.js")(ctx);
    return onCatchUp(event);
  });
});
