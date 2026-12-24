// The catch-up as a panel above the message box of OpenCode Desktop
// (docs/specs/catch-up.md). It draws what the message brings and holds no words
// and no rules of Workit: the app asks the person again after each change here.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 1;
/** The panel's share of the window's height; what is longer scrolls. */
const SHARE = 0.4;

// The app's own colors: the panel follows its theme, also while it is open.
const FILL = "surface-1";
const INK = "text-strong";

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isItem = (item) => isText(item?.text) && isMaybeText(item.mark) && isMaybeText(item.note);
const isSection = (section) =>
  isText(section?.name) && Array.isArray(section.items) && section.items.every(isItem);

/** The catch-up that a message carries, or null: damaged or unknown data, or a prompt's, shows nothing. */
const readPanel = (item) => {
  const data = item?.payload?.metadata?.workitCatchUp;
  const known =
    item?.type === "synthetic" &&
    data?.version === VERSION &&
    isText(data.title) &&
    isText(data.words?.close) &&
    Array.isArray(data.sections) &&
    data.sections.every(isSection);
  return known ? data : null;
};

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Composer = ctx.GetService("Composer");
  const Store = ctx.GetService("Store");
  // In memory and shared by the app's windows: closed in one is closed in all.
  const open = Store.Memory("open", {});
  const seen = Store.Memory("seen", []);
  const redraw = ctx.CreateSignal();
  let windowHeight = 800;

  const close = (sessionId) => {
    if (!sessionId || !open.Get()[sessionId]) return;
    const { [sessionId]: _closed, ...others } = open.Get();
    open.Set(others);
  };

  Server.OnEvent("session.inbox.enqueued").Connect((event) => {
    const { sessionID, item } = event.data ?? {};
    const data = readPanel(item);
    if (!data || !isText(sessionID) || seen.Get().includes(item.id)) return;
    seen.Set([...seen.Get(), item.id]);
    open.Set({ ...open.Get(), [sessionID]: data });
  });
  // A window that nobody touches is not drawn again by itself when another one closes the panel.
  open.Changed.Connect(() => redraw.Fire());
  Composer.Submitted.Connect((event) => close(event.sessionId));

  // The only slot that says how high the window is; it draws nothing.
  ctx.AddSlot({
    id: "height",
    at: "window.overlay",
    render: (_view, props) => {
      if (props.height && props.height !== windowHeight) {
        windowHeight = props.height;
        task.defer(() => redraw.Fire());
      }
      return null;
    },
  });

  /** The theme in use: what is drawn keeps its colors until the memo's version changes. */
  const themeKey = () => {
    try {
      const Theme = ctx.GetService("Theme");
      return `${Theme.Current().id}:${Theme.IsDark()}`;
    } catch {
      return "";
    }
  };

  const itemRow = (item) =>
    ui.row({ role: "listitem", w: "full" }, [
      item.mark
        ? ui.text(item.mark, { minW: 24, size: 13, color: INK, noWrap: true, tabular: true })
        : null,
      ui.col({ grow: 1, shrink: true, minW: 0 }, [
        ui.text(item.text, { size: 13, color: INK, wrap: true, selectable: true }),
        item.note
          ? ui.text(item.note, {
              size: 13,
              color: INK,
              weight: "semibold",
              wrap: true,
              selectable: true,
            })
          : null,
      ]),
    ]);

  /** Its name in a column of its own, the items beside it. */
  const sectionRow = ({ name, items }) =>
    ui.row({ w: "full", gap: 12 }, [
      ui.text(name, {
        role: "heading",
        w: 116,
        size: 13,
        weight: "semibold",
        color: INK,
        wrap: true,
      }),
      ui.col(
        { role: "list", label: name, grow: 1, shrink: true, minW: 0, gap: 3 },
        items.map((item) => itemRow(item)),
      ),
    ]);

  const panel = (view, data, dismiss) =>
    ui.frame(
      {
        role: "region",
        label: data.title,
        w: "full",
        maxH: Math.round(windowHeight * SHARE),
        mb: 8,
        fill: FILL,
        border: "border-base",
        radius: 8,
        clip: 8,
        keys: ["Escape"],
        onKey: view.Handler(dismiss),
      },
      [
        ui.row({ w: "full", px: 12, py: 8, gap: 8, align: "center" }, [
          ui.text(data.title, {
            role: "heading",
            size: 13,
            weight: "semibold",
            color: INK,
            wrap: true,
            grow: 1,
            shrink: true,
          }),
          ui.row(
            {
              key: "close",
              role: "button",
              label: data.words.close,
              help: data.words.close,
              focusable: true,
              center: true,
              w: 22,
              h: 22,
              radius: 4,
              hover: "surface-hover",
              onPress: view.Handler(dismiss),
            },
            [ui.icon("close", { size: 14, color: INK })],
          ),
        ]),
        ui.col(
          {
            shrink: true,
            scrollY: true,
            focusable: true,
            mx: 3,
            mb: 3,
            px: 9,
            pt: 2,
            pb: 9,
            gap: 10,
          },
          data.sections.map((section) => sectionRow(section)),
        ),
      ],
    );

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, props) => {
      const data = open.Get()[props.sessionId];
      const version = `${props.sessionId}:${themeKey()}:${open.Version()}:${redraw.Version()}`;
      return view.Memo("catch-up", version, () =>
        data ? panel(view, data, () => close(props.sessionId)) : null,
      );
    },
  });
});
