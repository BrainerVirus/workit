// The hidden field in OpenCode Desktop (docs/specs/secret-field.md). It is a
// plugin of its own beside the panel: a change of the panel's files must not
// ask the person again for this one, nor the other way round. It holds no words:
// they come with the question, for the same reason.
//
// The app's own `Dialog.PromptAsync` can hide the text too, but it draws the
// command as one text with the rest: a long one pushes the field and both
// buttons out of the window, and what the agent wrote looks like Workit's words.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC = "workit-secret";
const DIALOG = "field";
/** The command scrolls in a box of this height, so the field and the buttons are always in view. */
const COMMAND = 160;

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const changed = ctx.CreateSignal();
  /** The question on the screen: its words, its field, and what its answer goes to. */
  let shown = null;

  const call = async (directory, method, input) => {
    const answer = await Server.RpcAsync(RPC, method, input, { directory });
    return answer.ok ? (answer.json?.output ?? answer.json) : null;
  };

  const settle = (value) => {
    const last = shown;
    shown = null;
    changed.Fire();
    Dialog.Close();
    if (!last?.key) return;
    last.editor.SetText("");
    void call(last.directory, "answer", {
      id: last.id,
      key: last.key,
      ...(value ? { value } : {}),
    });
  };
  const run = () => {
    const value = shown?.editor?.Text();
    if (value) settle(value);
  };

  ctx.AddDialog({
    id: DIALOG,
    onDismiss: () => settle(),
    render: (view) => {
      const question = shown;
      if (!question?.key) return null;
      const { words, editor } = question;
      return view.Memo("field", `${question.id}:${editor.Version()}:${changed.Version()}`, () =>
        ui.col({ w: "full", pad: 16, gap: 12 }, [
          ui.col({ w: "full", gap: 2 }, [
            ui.text(words.name, { size: 16, weight: "semibold", color: "text-strong" }),
            ui.text(words.asker, { size: 12, color: "text-base" }),
          ]),
          ui.text(words.why, { color: "text-strong" }),
          ui.col({ w: "full", gap: 6 }, [
            ui.text(words.only, { size: 12, color: "text-base" }),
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
              [
                // A line of its own each, in a column: only there does the app wrap it.
                ui.col(
                  { w: "full" },
                  words.command.map((line) => ui.text(line, { mono: true, size: 12 })),
                ),
              ],
            ),
            ui.text(words.place, { size: 12, color: "text-base" }),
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
          ui.text(words.promise, { size: 12, color: "text-base" }),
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
    // Found: the app puts the place of an event into its data.
    const { id, sessions, anywhere, eventLocation } = event.data ?? {};
    if (shown || (!anywhere && !sessions?.includes(Sessions.Routed()?.id))) return;
    const directory = eventLocation?.directory;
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
    // A field of its own for each question: an undo in it brings back no older value.
    shown = { ...mine, ...question, editor: ctx.CreateEditor() };
    changed.Fire();
    Dialog.Open(DIALOG);
    task.defer(() => shown?.editor?.Focus());
  });

  Server.OnEvent("rpc.workit-secret.over").Connect((event) => {
    if (event.data?.id !== shown?.id) return;
    shown.editor?.SetText("");
    shown = null;
    changed.Fire();
    Dialog.Close();
  });
});
