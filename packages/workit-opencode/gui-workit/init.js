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
/** The shortest absence that a catch-up can follow, in milliseconds. */
const GONE = 30 * 60_000;
/** A line break or another control character. */
const isControl = (char) => char < " " || (char >= "\u007f" && char <= "\u009f");

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Dialog = ctx.GetService("Dialog");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const Layout = ctx.GetService("Layout");
  const changed = ctx.CreateSignal();
  /** The question on the screen: its words, its field, and what its answer goes to. */
  let shown = null;
  /** The last question that came while another one was shown. */
  let waiting = null;
  /** The place of `shown` is free: the one that waited gets it. */
  const free = () => {
    const next = waiting;
    shown = null;
    waiting = null;
    if (next) void ask(next);
  };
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
    if (!isOver)
      void call(directory, "answer", { id, key, ...(value ? { value } : {}) }).catch(() => null);
    free();
  };
  const run = () => {
    const value = shown?.editor?.Text();
    if (!value && !shown?.isOver) return;
    if (shown.isOver || !Array.from(value).some(isControl)) return settle(value);
    shown.isOdd = true;
    shown.editor.SetText("");
    changed.Fire();
  };

  /**
   * Shows the dialog. The app would give the field the focus: an empty one leaves it to the command,
   * so no sentence goes into it by chance. The person clicks the field.
   */
  const show = () => {
    Dialog.Open(DIALOG);
    Layout.Focus(shown.editor.Text() ? "secret" : "command");
  };

  ctx.AddDialog({
    id: DIALOG,
    // A click beside it closes any dialog here, and the rest of a value would go into the chat: it
    // comes back with what was typed. Escape is taken below, before the app closes the dialog for it.
    onDismiss: () => {
      if (shown?.editor) show();
    },
    render: (view) => {
      if (!shown?.editor) return null;
      const { id, words, editor, isOver, isOdd } = shown;
      const small = { wrap: true, size: 12, color: "text-base" };
      return view.Memo("field", `${id}:${editor.Version()}:${changed.Version()}`, () =>
        ui.frame(
          {
            w: "full",
            pad: 16,
            gap: 12,
            // Once it is over, Enter closes it from anywhere, as the sentence says.
            keys: isOver ? ["Escape", "Enter"] : ["Escape"],
            onKey: view.Handler(() => settle()),
          },
          [
            // First what is always the same, then who asks, then the agent's words, each under a label.
            ui.col({ w: "full", gap: 2 }, [
              ui.text(waiting ? `${words.title} · ${words.more}` : words.title, {
                wrap: true,
                size: 16,
                weight: "semibold",
                color: "text-strong",
              }),
              ui.text(words.asker, small),
            ]),
            ui.col({ w: "full", gap: 2 }, [
              ui.text(words.nameLabel, small),
              ui.text(words.name, { wrap: true, weight: "semibold", color: "text-strong" }),
              ui.text(words.whyLabel, small),
              ui.text(words.why, { wrap: true, color: "text-strong" }),
            ]),
            ui.col({ w: "full", gap: 6 }, [
              ui.text(words.only, small),
              ui.box(
                {
                  key: "command",
                  w: "full",
                  maxH: COMMAND,
                  scrollY: true,
                  focusable: true,
                  pad: 10,
                  radius: 6,
                  fill: "surface-1",
                  border: "border-weak",
                },
                [
                  ui.col({ w: "full" }, [
                    ui.text(words.command, { wrap: true, mono: true, size: 12 }),
                  ]),
                ],
              ),
              ...(words.scroll ? [ui.text(words.scroll, small)] : []),
              ui.text(words.place, small),
            ]),
            ui.field({
              key: "secret",
              w: "full",
              editor,
              secure: true,
              keys: ["Escape"],
              size: "large",
              placeholder: words.placeholder,
              onSubmit: view.Handler(run),
            }),
            isOver || isOdd
              ? ui.text(isOver ? words.late : words.odd, { wrap: true, color: "text-strong" })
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
          ],
        ),
      );
    },
  });

  const ask = async (event) => {
    // The app puts the place of a plugin's event into its data (seen in 2.6.7).
    const { id, sessions, anywhere, eventLocation } = event.data ?? {};
    if (id === shown?.id || (!anywhere && !sessions?.includes(Sessions.Routed()?.id))) return;
    const directory = eventLocation?.directory ?? event.directory;
    if (shown) {
      waiting = event;
      changed.Fire();
      await call(directory, "take", { id, local: Server.IsLocal(), busy: true }).catch(() => null);
      return;
    }
    // Set before the first wait: this window takes one question at a time.
    const mine = { id, directory };
    shown = mine;
    const question = await call(directory, "take", { id, local: Server.IsLocal() }).catch(
      () => null,
    );
    if (shown !== mine) return;
    if (!question?.key) return free();
    // Not under the hands of a person who writes: the dialog may take the focus from the message box.
    Object.assign(mine, question);
    for (let isAllowed = false; ;) {
      const rest = QUIET - (Date.now() - typedAt) / 1000;
      if (rest > 0) await task.wait(rest);
      else if (isAllowed) break;
      else {
        const may = await call(directory, "open", { id, key: mine.key }).catch(() => null);
        isAllowed = Boolean(may?.open);
        if (!isAllowed && shown === mine) free();
      }
      if (shown !== mine) return;
    }
    // A field of its own for each question: an undo in it brings back no older value.
    mine.editor = ctx.CreateEditor();
    mine.editor.KeyPressed.Connect((key) => {
      if (key === "Escape") settle();
    });
    changed.Fire();
    show();
  };
  Server.OnEvent("rpc.workit-secret.asked").Connect(ask);

  // The part goes away with its dialog, as after an update of the plugin: the agent does not wait for it.
  ctx.Disposing.Connect(() => {
    const { directory, id, key, isOver } = shown ?? {};
    if (key && !isOver) void call(directory, "answer", { id, key, gone: true }).catch(() => null);
  });

  Server.OnEvent("rpc.workit-secret.over").Connect((event) => {
    if (!shown || event.data?.id !== shown.id) return;
    // It still waits for the person to stop writing: nothing is on the screen.
    if (!shown.editor) return free();
    // Closed here, also when it is empty, what they type next would go into the message box, and to the model.
    shown.isOver = true;
    shown.editor.SetText("");
    changed.Fire();
  });

  // The catch-up above the message box (catch-up.js): its code loads with the first one.
  let catchUp = null;
  const onCatchUp = (event) => {
    catchUp ??= require("./catch-up.js")(ctx);
    return catchUp.onChanged(event);
  };
  Server.OnEvent("rpc.workit-catch-up.changed").Connect(onCatchUp);
  /** When the person last used this window; at its start nobody knows how long they were gone. */
  let usedAt = 0;
  const askBack = async ({ id: session, directory }) => {
    if (catchUp?.stands(session)) return;
    const { ok, json } = await Server.RpcAsync(
      "workit-catch-up",
      "back",
      { session },
      { directory },
    );
    const { id } = json?.output ?? json ?? {};
    if (id) await onCatchUp({ data: { session, id, eventLocation: { directory } } });
    // The server was not ready, or the session was off the screen, as for a moment at the app's start:
    // the next sign of them asks again.
    if (!ok || (id && !catchUp.stands(session))) usedAt = 0;
  };
  /** They use it now, or (`false`) leave it. After a long gap the server part is asked once whether a catch-up is owed. */
  const onUsed = (isHere) => {
    // A clock that was set back makes it long too.
    if (Math.abs(Date.now() - usedAt) >= GONE) {
      const session = Sessions.Routed();
      // It waits for a session that can show one.
      if (isHere === false || !session || session.parentId) return;
      void askBack(session);
    }
    usedAt = Date.now();
  };
  ctx.FocusChanged.Connect(onUsed);
  ctx.GetService("App").VisibilityChanged.Connect(onUsed);
  Sessions.RoutedChanged.Connect(onUsed);
  Composer?.TextChanged?.Connect(onUsed);
  // No event says that the window is there already.
  onUsed();
});
