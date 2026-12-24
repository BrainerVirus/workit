// The catch-up as a panel above the message box of OpenCode Desktop
// (docs/specs/catch-up.md). It draws what the message brings and holds no words
// and no rules of Workit: the app asks the person again after each change here.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 1;
const SCHEMES = ["system", "light", "dark"];
/** The panel's share of the window's height; what is longer scrolls. */
const SHARE = 0.4;

const LOOKS = {
  // The app's own colors, so it follows its theme by itself.
  system: {
    fill: "surface-1",
    border: "border-base",
    strong: "text-strong",
    base: "text-strong",
    hover: "surface-hover",
  },
  light: {
    fill: ui.hex("#FFFFFF"),
    border: ui.hex("#D4D4D8"),
    strong: ui.hex("#18181B"),
    base: ui.hex("#3F3F46"),
    hover: ui.hex("#F4F4F5"),
  },
  dark: {
    fill: ui.hex("#1C1C1F"),
    border: ui.hex("#52525B"),
    strong: ui.hex("#FAFAFA"),
    base: ui.hex("#D4D4D8"),
    hover: ui.hex("#2E2E33"),
  },
};

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isItem = (item) => isText(item?.text) && isMaybeText(item.mark) && isMaybeText(item.note);
const isSection = (section) =>
  isText(section?.name) && Array.isArray(section.items) && section.items.every(isItem);

/** The catch-up that a message carries, or null: damaged or unknown data shows nothing. */
const readPanel = (item) => {
  const data = item?.payload?.metadata?.workitCatchUp;
  const known =
    data?.version === VERSION &&
    isText(data.title) &&
    ["close", "theme", ...SCHEMES].every((name) => isText(data.words?.[name])) &&
    Array.isArray(data.sections) &&
    data.sections.every(isSection);
  return known ? data : null;
};

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Composer = ctx.GetService("Composer");
  const Store = ctx.GetService("Store");
  const scheme = Store.Value("scheme", "system");
  // In memory and shared by the app's windows: closed in one is closed in all.
  const open = Store.Memory("open", {});
  const seen = Store.Memory("seen", []);
  const resized = ctx.CreateSignal();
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
  Composer.Submitted.Connect((event) => close(event.sessionId));

  // The only slot that says how high the window is; it draws nothing.
  ctx.AddSlot({
    id: "height",
    at: "window.overlay",
    render: (_view, props) => {
      if (props.height && props.height !== windowHeight) {
        windowHeight = props.height;
        task.defer(() => resized.Fire());
      }
      return null;
    },
  });

  /**
   * `selected` tells a screen reader, but paints the app's own faint ground over
   * a fill: the choice has its colors, those of the panel turned round, inside.
   */
  const schemeButton = (view, look, words, name, picked) =>
    ui.row(
      {
        key: name,
        role: "radio",
        label: words[name],
        focusable: true,
        radius: 4,
        selected: picked,
        hover: look.hover,
        onPress: view.Handler(() => scheme.Set(name)),
      },
      [
        ui.row({ px: 6, py: 2, radius: 4, ...(picked ? { fill: look.strong } : {}) }, [
          ui.text(words[name], { size: 11, color: picked ? look.fill : look.base, noWrap: true }),
        ]),
      ],
    );

  const itemRow = (look, item) =>
    ui.row({ role: "listitem", w: "full" }, [
      item.mark
        ? ui.text(item.mark, { minW: 20, size: 13, color: look.base, noWrap: true, tabular: true })
        : null,
      ui.col({ grow: 1, shrink: true, minW: 0 }, [
        ui.text(item.text, { size: 13, color: look.base, wrap: true, selectable: true }),
        item.note
          ? ui.text(item.note, {
              size: 13,
              color: look.strong,
              weight: "semibold",
              wrap: true,
              selectable: true,
            })
          : null,
      ]),
    ]);

  /** Its name in a column of its own, the items beside it. */
  const sectionRow = (look, { name, items }) =>
    ui.row({ w: "full", gap: 12 }, [
      ui.text(name, {
        role: "heading",
        w: 116,
        size: 13,
        weight: "semibold",
        color: look.strong,
        wrap: true,
      }),
      ui.col(
        { role: "list", label: name, grow: 1, shrink: true, minW: 0, gap: 3 },
        items.map((item) => itemRow(look, item)),
      ),
    ]);

  const panel = (view, data, picked, dismiss) => {
    const look = LOOKS[picked];
    return ui.frame(
      {
        role: "region",
        label: data.title,
        w: "full",
        maxH: Math.round(windowHeight * SHARE),
        mb: 8,
        fill: look.fill,
        border: look.border,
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
            color: look.strong,
            wrap: true,
            grow: 1,
            shrink: true,
          }),
          ui.frame(
            { direction: "row", role: "group", label: data.words.theme, focusGroup: true },
            SCHEMES.map((name) => schemeButton(view, look, data.words, name, name === picked)),
          ),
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
              hover: look.hover,
              onPress: view.Handler(dismiss),
            },
            [ui.icon("close", { size: 14, color: look.strong })],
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
          data.sections.map((section) => sectionRow(look, section)),
        ),
      ],
    );
  };

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, props) => {
      const data = open.Get()[props.sessionId];
      const picked = SCHEMES.includes(scheme.Get()) ? scheme.Get() : "system";
      const version = `${props.sessionId}:${picked}:${open.Version()}:${resized.Version()}`;
      return view.Memo("catch-up", version, () =>
        data ? panel(view, data, picked, () => close(props.sessionId)) : null,
      );
    },
  });
});
