// The catch-up right above the message box of OpenCode Desktop (docs/specs/catch-up.md): all of it,
// or one line when the person folds it. init.js loads this with the first one that comes. Its place in the window
// stands only while there is one, so the rest of the time the app has nothing of it to draw or ask.
// The words come ready from the server part. The card is the app's own question box in its measures.
const ui = require("@opencode/ui");

const RPC = "workit-catch-up";
const BOX = "catch-up-comment";
/** The list scrolls from this height on, or from a lower one in a low window: the message box with
 * a row of quotes and the head of the window need the rest of it. */
const MOST = 320;
const LEAST = 60;
const REST = 290;
/** The comment box opens under this key, so the app has it for nothing of its own. */
const askKey = (at) => `catch-up-ask-${at}`;
/** The app's sizes: a heading, a text of the conversation's box, a description. */
const HEAD = { size: 13, weight: 530, lineHeight: 20, color: "text-strong" };
const BODY = { size: 13, lineHeight: 20 };
const SMALL = { size: 12, lineHeight: 18 };

module.exports = (ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const Popover = ctx.GetService("Popover");
  const changed = ctx.CreateSignal();
  /** By session: what stands above its message box. */
  const shown = new Map();
  let place = null;
  /** The list has at most this height. */
  let height = MOST;
  let ruler = null;

  /**
   * The app tells no plugin that its window got lower, but it hands the height to a strip under the
   * window and draws that again when it changes. This one is empty and takes no room; it is there
   * while a list is open.
   */
  const measure = () =>
    ctx.AddSlot({
      id: "catch-up-height",
      at: "window.bottom",
      render: (_view, props) => {
        const next = props.height
          ? Math.min(MOST, Math.max(LEAST, Math.round(props.height) - REST))
          : MOST;
        if (next !== height) {
          height = next;
          task.defer(() => changed.Fire());
        }
        return null;
      },
    });
  /** After each change of what is shown or open. */
  const update = () => {
    if ([...shown.values()].some((item) => item.isOpen)) ruler ??= measure();
    else {
      ruler?.Withdraw();
      ruler = null;
    }
    if (shown.size === 0) {
      place?.Withdraw();
      place = null;
    } else changed.Fire();
  };
  const remove = (session) => {
    if (shown.delete(session)) update();
  };
  /** The person sends it away: the message box takes the keyboard back, as after the app's question. */
  const dismiss = (item) => {
    remove(item.session);
    void Server.RpcAsync(RPC, "close", { id: item.id }, { directory: item.directory });
    Composer.Focus();
  };
  const turn = (item) => {
    item.isOpen = !item.isOpen;
    update();
  };
  /** What the person writes on a question, and the one they quoted last. */
  const editor = ctx.CreateEditor();
  let answering = null;
  /** What came for that session meanwhile: the card stays as it is under their hands. */
  let late = null;
  const isAnswering = () => Popover.IsOpen(BOX);
  /** Closed by them: the message box has the keyboard again. */
  const close = () => {
    editor.SetText("");
    Popover.Close();
    Composer.Focus();
  };
  editor.KeyPressed.Connect(close);
  // The app says nothing of a popover that it closed.
  editor.FocusChanged.Connect(() =>
    task.defer(() => {
      if (!late || isAnswering()) return;
      const event = late;
      late = null;
      void onChanged(event);
    }),
  );
  /** The app's own card in the message box: a note has the question and what they wrote on it. */
  const add = () => {
    const text = editor.Text().trim();
    const { quote } = answering.ask;
    if (text) Composer.AttachNote({ title: quote, text });
    else Composer.AttachQuote({ text: quote });
    close();
  };
  const answer = (item, ask, at) => {
    // It takes none while it holds a shell command.
    if (!Composer.Quotable()) return;
    if (answering?.ask !== ask) editor.SetText("");
    answering = { item, ask };
    Popover.Open({ id: BOX, anchorKey: askKey(at), align: "end", gap: 4 });
    editor.Focus();
  };
  // The app's box for the comment on a quote, in its measures: it opens its own for no plugin.
  ctx.AddPopover({
    id: BOX,
    width: 320,
    render: (view) =>
      ui.col({ w: 320, pad: 12, gap: 10, radius: 8, fill: "surface-1", shadow: "floating" }, [
        ui.row({ w: "full", gap: 12 }, [
          ui.box({ w: 2, fill: "border-base" }),
          ui.text(answering.ask.quote, {
            ...BODY,
            grow: 1,
            shrink: true,
            minW: 0,
            wrap: true,
            maxLines: 2,
            color: "text-base",
          }),
        ]),
        ui.row({ w: "full", gap: 12, align: "center" }, [
          ui.field({
            key: "comment",
            editor,
            variant: "bare",
            grow: 1,
            keys: ["Escape"],
            label: answering.item.add,
            placeholder: answering.item.comment,
            onSubmit: view.Handler(add),
          }),
          ui.iconButton({
            key: "add",
            icon: "check",
            size: "small",
            variant: "ghost-muted",
            label: answering.item.add,
            help: answering.item.add,
            helpSide: "top",
            onPress: view.Handler(add),
          }),
        ]),
      ]),
  });

  const header = (view, item) =>
    ui.row({ key: "head", w: "full", gap: 8, align: "center" }, [
      ui.row(
        {
          key: "line",
          grow: 1,
          shrink: true,
          minW: 0,
          gap: 8,
          align: "center",
          pl: 8,
          pr: 4,
          py: 4,
          radius: 6,
          hover: "surface-hover",
          press: "surface-press",
          role: "button",
          label: item.name,
          focusable: true,
          onPress: view.Handler(() => turn(item)),
        },
        [
          ui.text(item.title, { ...HEAD, noWrap: true }),
          ...(item.isOpen
            ? [ui.spacer({ grow: 1 })]
            : [
                ui.text(item.line, {
                  ...BODY,
                  grow: 1,
                  shrink: true,
                  minW: 0,
                  truncate: true,
                  color: "text-weak",
                }),
                ...(item.away
                  ? [ui.text(item.away, { ...SMALL, noWrap: true, color: "text-weaker" })]
                  : []),
              ]),
          ui.box({ rotate: item.isOpen ? 0 : 180 }, [
            ui.icon("chevron-down", { size: 16, color: "icon-weak" }),
          ]),
        ],
      ),
      ui.iconButton({
        key: "dismiss",
        icon: "close",
        variant: "ghost-muted",
        label: item.close,
        help: item.close,
        helpSide: "top",
        onPress: view.Handler(() => dismiss(item)),
      }),
    ]);

  const question = (view, item, ask, at) =>
    ui.row({ key: askKey(at), align: "start", w: "full", gap: 8 }, [
      ui.text(`${at + 1}.`, {
        ...BODY,
        w: item.asks.length > 9 ? 20 : 14,
        tabular: true,
        textAlign: "end",
        color: "text-weak",
      }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
        ui.markdown({ source: ask.text, size: 13, lineHeight: 20, color: "text-strong" }),
        ...(ask.advice
          ? [ui.markdown({ source: ask.advice, size: 13, lineHeight: 20, color: "text-weak" })]
          : []),
      ]),
      // Always there: on a touch screen nothing is ever under the pointer.
      ui.iconButton({
        key: `quote-${at}`,
        icon: "outline-quote",
        variant: "ghost-muted",
        size: "small",
        label: item.quote,
        help: item.quote,
        helpSide: "top",
        onPress: view.Handler(() => answer(item, ask, at)),
      }),
    ]);

  const quiet = ({ label, text }, at) =>
    ui.row({ key: `row-${at}`, w: "full", gap: 8, align: "start" }, [
      ...(label ? [ui.text(label, { ...SMALL, w: 84, color: "text-weaker" })] : []),
      ui.text(text, {
        ...SMALL,
        grow: 1,
        shrink: true,
        minW: 0,
        wrap: true,
        selectable: true,
        color: "text-weak",
      }),
    ]);

  const body = (view, item) =>
    ui.col({ key: "body", w: "full", maxH: height, scrollY: true, gap: 10, pl: 8, pr: 4, pb: 6 }, [
      ...item.asks.map((ask, at) => question(view, item, ask, at)),
      ...(item.asks.length && item.rows.length ? [ui.divider({ color: "border-weak" })] : []),
      ui.col(
        { key: "rows", w: "full", gap: 4 },
        item.rows.map((row, at) => quiet(row, at)),
      ),
    ]);

  const card = (view, item) =>
    ui.frame(
      {
        key: "card",
        direction: "col",
        w: "full",
        gap: 6,
        pad: 6,
        radius: 10,
        fill: "bg-base",
        shadow: "raised",
        role: "region",
        label: item.name,
        focusable: false,
        keys: ["Escape"],
        onKey: view.Handler(() => (item.isOpen ? turn(item) : dismiss(item))),
      },
      [header(view, item), ...(item.isOpen ? [body(view, item)] : [])],
    );

  const onChanged = async (event) => {
    const { id, session, eventLocation } = event.data ?? {};
    if (answering?.item.session === session && isAnswering()) {
      late = event;
      return;
    }
    if (!id) return remove(session);
    // A helper's session has no message box to stand above.
    const routed = Sessions.Routed();
    if (routed?.id !== session || routed.parentId) return;
    const directory = eventLocation?.directory;
    const reply = await Server.RpcAsync(RPC, "take", { id }, { directory }).catch(() => null);
    const item = reply?.ok ? (reply.json?.output ?? reply.json) : null;
    // Too late: the line in the conversation has it.
    if (!item?.title) return;
    // The event and the answer to this window's own question name the same one.
    if (shown.get(session)?.id === id) return;
    shown.set(session, { ...item, session, directory, isOpen: true });
    place ??= ctx.AddSlot({
      id: "catch-up",
      at: "composer.before",
      render: (view, props) => {
        const own = shown.get(props.sessionId);
        if (!own) return null;
        return view.Memo("catch-up", `${own.id}:${height}:${changed.Version()}`, () =>
          card(view, own),
        );
      },
    });
    update();
  };
  return { onChanged, stands: (session) => shown.has(session) };
};
