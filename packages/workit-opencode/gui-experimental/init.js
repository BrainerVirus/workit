// The catch-up as a panel above the message box of OpenCode Desktop
// (docs/specs/catch-up-panel.md): whole, or as one row that shows an item at a
// time; an item can be quoted. It draws what the message brings and holds no
// words and no rules of Workit: the app asks the person again after each change
// here, which is also why no formatter touches this file.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 1;
/** The panel's share of the window's height; what is longer scrolls. */
const SHARE = 0.4;

// The row. Times are in seconds, lengths in points.
const ROW = 32;
/** How long an item stands at least, and the letters a person reads in a second. */
const LEAST = 4;
const LETTERS = 15;
/** A text longer than the row: how fast it goes by, and how long its start and its end stand. */
const SPEED = 80;
const REST = 1.5;
/** The app's `slide` starts again when it is over; it is taken off at this part of it, 0.4% before the end. */
const CUT = 0.96;
/** `slide` counts in widths of what it moves. */
const MOVER = 100;
/** Without movement a long text goes on by what is in view, less this. */
const OVERLAP = 40;
const RULER = 4000;

// The app's own colors: the panel follows its theme, also while it is open.
const FILL = "surface-1";
const INK = "text-strong";

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isItem = (item) => isText(item?.text) && isMaybeText(item.mark) && isMaybeText(item.note);
const isSection = (section) =>
  isText(section?.name) && Array.isArray(section.items) && section.items.every(isItem);

/** Data of 4.1.0 have no words for the row: they are drawn whole. */
const canFold = ({ words }) => [words.fold, words.unfold, words.pause, words.resume].every(isText);
/** Nor words for a quote: `quote` names the control, `from` the card, and `source` tells the model. */
const canQuote = ({ words }) => [words.quote, words.from, words.source].every(isText);

/** What the row shows, one after the other: every item of every section, in the panel's order. */
const rowsOf = (data) =>
  data.sections.flatMap(({ name, items }, section) =>
    items.map(({ mark, text, note }, nth) => ({
      section,
      nth,
      name,
      place: `${nth + 1}/${items.length}`,
      // The place says the number already.
      text: [mark?.replace(/^\d+\.\s*/u, ""), text, note && `· ${note}`]
        .filter(Boolean)
        .join(" "),
    })),
  );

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
  // In memory and shared by the app's windows: closed in one, the others drop it when next drawn.
  const open = Store.Memory("open", {});
  const seen = Store.Memory("seen", []);
  /** Saved with the app: the person's choice holds for every panel until they change it. */
  const small = Store.Value("small", false);
  const changed = ctx.CreateSignal();
  let windowHeight = 800;

  const close = (sessionId) => {
    if (!sessionId || !open.Get()[sessionId]) return;
    const { [sessionId]: _closed, ...others } = open.Get();
    open.Set(others);
  };

  Server.OnEvent("session.inbox.enqueued").Connect((event) => {
    const { sessionID, inboxID: id, item } = event.data ?? {};
    const data = readPanel(item);
    if (!data || !isText(sessionID) || !isText(id) || seen.Get().includes(id)) return;
    seen.Set([...seen.Get(), id]);
    open.Set({ ...open.Get(), [sessionID]: { ...data, id } });
  });
  Composer.Submitted.Connect((event) => close(event.sessionId));

  // The only slot that says how high the window is; it draws nothing.
  ctx.AddSlot({
    id: "height",
    at: "window.overlay",
    render: (_view, props) => {
      if (props.height && props.height !== windowHeight) {
        windowHeight = props.height;
        task.defer(() => changed.Fire());
      }
      return null;
    },
  });

  // What the row shows. `over`: how much of the text does not fit; `gone`: how
  // much of that went by. One timer at most, and none while it stands still.
  const App = ctx.GetService("App");
  const start = (id, rows) => ({ id, rows, at: 0, turn: 0, over: 0, gone: 0, run: null });
  let line = start("", []);
  let width = 0;
  let timer = null;
  let drawn = false;
  const halts = { pointer: false, focus: false, person: false, hidden: false };
  /** Whether `focusCatcher` was scrolled; it starts anew, with the next number, when the person types again. */
  let scrolled = false;
  let visits = 0;
  /** The item to show in the panel that the row opens. */
  let target = null;

  const cancel = () => {
    if (timer) task.cancel(timer);
    timer = null;
  };
  const go = (at) => {
    const { rows, turn } = line;
    line = {
      ...line,
      at: (at + rows.length) % rows.length,
      turn: turn + 1,
      over: 0,
      gone: 0,
      run: null,
    };
  };
  /** Seconds until the next step; null when there is none. */
  const wait = () => {
    const { rows, at, turn, over, run } = line;
    if (!rows.length || Object.values(halts).some(Boolean)) return null;
    if (run) return run.seconds;
    // One item alone goes by once if it is long, and then stands.
    if (rows.length < 2 && (over === 0 || turn > 0)) return null;
    if (over > 0 && !App.ReducedMotion()) return REST;
    const letters = rows[at].text.length;
    const shown = over > 0 && width > 0 ? width / (width + over) : 1;
    return Math.max(LEAST, (letters * shown) / LETTERS);
  };
  const plan = () => {
    cancel();
    const seconds = wait();
    if (seconds !== null) timer = task.delay(seconds, step);
  };
  const step = () => {
    timer = null;
    // Nobody sees the row now: another page or session. Drawing it goes on from here.
    if (!drawn) return;
    drawn = false;
    const { at, over, gone, run } = line;
    if (run) line = { ...line, gone: over, run: null };
    else if (gone >= over) go(at + 1);
    else if (App.ReducedMotion())
      line = { ...line, gone: Math.min(over, gone + Math.max(OVERLAP, width - OVERLAP)) };
    else
      line = { ...line, run: { seconds: Math.max(1, (over - gone) / SPEED), since: Date.now() } };
    changed.Fire();
    plan();
  };
  /** The app says how much of a text does not fit as soon as it is drawn, and when the width changes. */
  const measured = (turn, hidden) => {
    const over = hidden < 1 ? 0 : hidden;
    if (turn !== line.turn || line.gone > 0 || line.run || line.over === over) return;
    line = { ...line, over };
    plan();
  };
  const halt = (why, value) => {
    if (halts[why] === value) return;
    halts[why] = value;
    const { over, gone, run } = line;
    if (value && run) {
      // `slide` goes slowly at both ends; the text stays where it is now.
      const part = Math.min(1, ((Date.now() - run.since) / 1000 / run.seconds) * CUT);
      const went = (over - gone) * ((1 - Math.cos(Math.PI * part)) / 2);
      line = { ...line, gone: gone + went, run: null };
    }
    plan();
    changed.Fire();
  };
  App.VisibilityChanged.Connect((visible) => halt("hidden", !visible));
  App.ReducedMotionChanged.Connect(() => {
    line = { ...line, gone: 0, run: null };
    plan();
    changed.Fire();
  });
  Composer.FocusChanged.Connect((focused) => {
    if (!focused || !scrolled) return;
    scrolled = false;
    visits += 1;
    changed.Fire();
    halt("focus", false);
  });

  const fold = () => {
    target = null;
    small.Set(true);
    // The person goes on typing; the row would stand still while it had the keyboard.
    Composer.Focus();
  };
  const unfold = () => {
    cancel();
    halts.pointer = false;
    halts.focus = false;
    target = line.rows[line.at] ?? null;
    small.Set(false);
    task.spawn(async () => {
      await task.wait();
      ctx.GetService("Layout").Focus("target");
    });
  };

  /** The theme in use: what is drawn keeps its colors until the memo's version changes. */
  const themeKey = () => {
    try {
      const Theme = ctx.GetService("Theme");
      return `${Theme.Current().id}:${Theme.IsDark()}`;
    } catch {
      return "";
    }
  };

  const icon = (name) => ui.icon(name, { size: 14, color: INK });
  /** The app has no icon for these two. */
  const glyph = (...shapes) =>
    ui.canvas({
      w: 14,
      h: 14,
      viewBox: [14, 14],
      shapes: shapes.map((shape) => ({ ...shape, fill: INK })),
    });
  const PAUSE = [
    { kind: "rect", rect: [4, 3, 2, 8] },
    { kind: "rect", rect: [8, 3, 2, 8] },
  ];
  const RESUME = [{ kind: "polygon", points: [[5, 3], [11, 7], [5, 11]] }];

  const control = (key, sign, label, onPress, place = {}) =>
    ui.row(
      {
        key,
        role: "button",
        label,
        help: label,
        focusable: true,
        center: true,
        w: 22,
        h: 22,
        radius: 4,
        hover: "surface-hover",
        onPress,
        ...place,
      },
      [sign],
    );

  const itemRow = (item, aimed, quote) =>
    ui.row(
      {
        role: "listitem",
        w: "full",
        hoverGroup: true,
        ...(aimed ? { key: "target", focusable: true, radius: 4, fill: "surface-hover" } : {}),
      },
      [
        item.mark
          ? ui.text(item.mark, { minW: 24, size: 13, color: INK, noWrap: true, tabular: true })
          : null,
        ui.col({ grow: 1, shrink: true, minW: 0, pr: quote ? 26 : 0 }, [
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
        quote,
      ],
    );

  /** Its name in a column of its own, the items beside it. */
  const sectionRow = ({ name, items }, section, quoted) =>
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
        items.map((item, nth) =>
          itemRow(item, target?.section === section && target.nth === nth, quoted(item)),
        ),
      ),
    ]);

  /** The app has no word on what is selected, so an item is quoted as a whole. */
  const quoteOf = (view, { words }) =>
    canQuote({ words }) && Composer.Quotable()
      ? (item) =>
          control(
            "quote",
            icon("comment"),
            words.quote,
            view.Handler(() =>
              Composer.AttachQuote({
                text: [item.text, item.note].filter(Boolean).join("\n"),
                label: words.from,
                source: words.source,
              }),
            ),
            { pin: { top: -3, right: 0 }, revealOnHover: true },
          )
      : () => null;

  const panel = (view, data, dismiss) =>
    ui.frame(
      {
        key: "whole",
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
          canFold(data)
            ? control("fold", icon("collapse"), data.words.fold, view.Handler(fold))
            : null,
          control("close", icon("close"), data.words.close, view.Handler(dismiss)),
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
          },
          [
            // One stop of the Tab key; the arrows go from item to item.
            ui.frame(
              { role: "list", label: data.title, w: "full", gap: 10, focusGroup: true },
              data.sections.map((section, at) => sectionRow(section, at, quoteOf(view, data))),
            ),
          ],
        ),
      ],
    );

  /** The text in the row: it stands, goes by, or stands where it was stopped. */
  const moving = ({ rows, at, over, gone, run, turn }) => {
    const text = ui.text(rows[at].text, { key: "text", size: 13, color: INK, noWrap: true });
    if (gone === 0 && !run) return text;
    const slide = run && {
      loop: `slide:${run.seconds / CUT}:${(gone - over) / MOVER}:0`,
    };
    return ui.row({ key: "gone", w: MOVER, shrink: false, offset: { x: -gone, y: 0 } }, [
      ui.row({ key: `run${turn}:${gone}`, w: MOVER, shrink: false, ...slide }, [text]),
    ]);
  };

  /** How wide the text's part is, read off something that is wider: what steps without movement. */
  const ruler = (handlers) =>
    ui.row(
      {
        key: "ruler",
        pin: { left: 0, right: 0, bottom: 0 },
        h: 1,
        opacity: 0,
        scrollX: true,
        onScroll: handlers.Handler(({ maxX }) => {
          width = RULER - maxX;
        }),
      },
      [ui.box({ w: RULER, h: 1, shrink: false })],
    );

  /**
   * The app tells nobody that the keyboard came to an element, but it scrolls to
   * it. So the row stands one point too low in a box of its own, and a scroll
   * is the keyboard. A wheel does it too, but only under the pointer.
   */
  const focusCatcher = (view, children) =>
    ui.col(
      {
        key: `row${visits}`,
        w: "full",
        h: ROW,
        ...(halts.focus ? {} : { scrollY: true, stickBottom: true }),
        onScroll: view.Handler(({ y, maxY }) => {
          if (y >= maxY) return;
          scrolled = true;
          if (!halts.pointer) halt("focus", true);
        }),
      },
      [
        ui.row(
          { key: "in", w: "full", h: ROW + 1, pr: 5, shrink: false, align: "start" },
          children,
        ),
      ],
    );

  const row = (view, data, dismiss) => {
    const { rows, at, turn } = line;
    const { name, place, text } = rows[at];
    const still = App.ReducedMotion();
    const tall = (node) => ui.row({ h: ROW, center: true }, [node]);
    return ui.frame(
      {
        key: "small",
        role: "region",
        label: data.title,
        w: "full",
        mb: 8,
        fill: FILL,
        border: "border-base",
        radius: 8,
        keys: ["Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"],
        onKey: view.Handler(({ keyName }) => {
          if (keyName === "Escape") return dismiss();
          go(at + (keyName === "ArrowUp" || keyName === "ArrowLeft" ? -1 : 1));
          plan();
          changed.Fire();
        }),
        onHover: view.Handler(({ entered }) => halt("pointer", entered === true)),
      },
      [
        focusCatcher(view, [
          ui.row(
            {
              key: "line",
              role: "button",
              label: `${name} ${place}: ${text}`,
              help: data.title,
              focusable: true,
              grow: 1,
              shrink: true,
              minW: 0,
              h: ROW - 6,
              m: 3,
              px: 9,
              radius: 5,
              onPress: view.Handler(unfold),
            },
            [
              ui.row(
                {
                  key: `item${turn}`,
                  w: "full",
                  clip: true,
                  h: ROW - 6,
                  gap: 8,
                  align: "center",
                  ...(still ? {} : { enter: "fade slide-up spring:0.4" }),
                },
                [
                  ui.text(`${name} ${place}`, {
                    size: 13,
                    weight: "semibold",
                    color: INK,
                    noWrap: true,
                    tabular: true,
                  }),
                  ui.row({ key: "part", grow: 1, shrink: true, minW: 0, h: ROW - 6 }, [
                    ui.row(
                      {
                        key: "view",
                        w: "full",
                        h: ROW - 6,
                        align: "center",
                        scrollX: true,
                        onScroll: view.Handler(({ maxX }) => measured(turn, maxX)),
                      },
                      [moving(line)],
                    ),
                    still ? ruler(view) : null,
                  ]),
                ],
              ),
            ],
          ),
          tall(
            control(
              "pause",
              glyph(...(halts.person ? RESUME : PAUSE)),
              halts.person ? data.words.resume : data.words.pause,
              view.Handler(() => halt("person", !halts.person)),
            ),
          ),
          tall(control("unfold", icon("expand"), data.words.unfold, view.Handler(unfold))),
          tall(control("close", icon("close"), data.words.close, view.Handler(dismiss))),
        ]),
      ],
    );
  };

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, props) => {
      const data = open.Get()[props.sessionId];
      const dismiss = () => {
        cancel();
        close(props.sessionId);
      };
      const folded = data !== undefined && canFold(data) && small.Get();
      if (folded) {
        if (line.id !== data.id) {
          cancel();
          line = start(data.id, rowsOf(data));
        }
        drawn = true;
        // Only when there is a step to come: a deferred call draws again.
        if (!timer && wait() !== null) task.defer(plan);
      }
      const version = [props.sessionId, themeKey(), open, small, changed]
        .map((each) => each?.Version?.() ?? each)
        .concat(Composer.Quotable())
        .join(":");
      return view.Memo("catch-up", version, () =>
        data ? (folded ? row : panel)(view, data, dismiss) : null,
      );
    },
  });
});
