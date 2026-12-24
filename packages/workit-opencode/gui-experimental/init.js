// The catch-up as a panel above the message box of OpenCode Desktop
// (docs/specs/catch-up-panel.md): whole, or as a chip that shows an item at a
// time; an item can be quoted. It draws what the message brings and holds no
// words and no rules of Workit: the app asks the person again after each change
// here, which is also why no formatter touches this file.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 1;
/** The panel's share of the window's height; what is longer scrolls. */
const SHARE = 0.4;

// The chip: as high as the app's own ("2 subagents"), in the strip that the app
// keeps free for those above the message box, and short enough to leave them the
// left half and its button to the newest message the middle.
// Times are in seconds, lengths in points.
const ROW = 32;
const SHARE_OF_ROW = "45%";
/** From the strip to the message box. */
const GAP = 10;
/** How long an item stands at least, and the letters a person reads in a second. */
const LEAST = 4;
const LETTERS = 15;
/** A text longer than the chip: how fast it goes by, and how long its start and its end stand. */
const SPEED = 80;
const REST = 1.5;
/** So often each long text goes by; a moving text costs the battery, so later it stands, cut. */
const ROUNDS = 2;
/** The app's `slide` starts again when it is over; it is taken off at this part of it, 0.4% before the end. */
const CUT = 0.96;
/** `slide` counts in widths of what it moves. */
const MOVER = 100;
/** Without movement a long text goes on by what is in view, less this. */
const OVERLAP = 40;
const RULER = 4000;
/** Less room than this shows no text worth moving: a narrow window has the place alone. */
const LEGIBLE = 60;
const FADE = 14;
const QUOTE_WIDTH = 320;

// The app's own colors: the panel follows its theme, also while it is open.
const FILL = "surface-1";
const INK = "text-strong";

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isItem = (item) => isText(item?.text) && isMaybeText(item.mark) && isMaybeText(item.note);
const isSection = (section) =>
  isText(section?.name) && Array.isArray(section.items) && section.items.every(isItem);

/** Data of 4.1.0 have no words for the chip: they are drawn whole. */
const canFold = ({ words, sections }) =>
  [words.fold, words.unfold, words.pause, words.resume].every(isText) &&
  sections.some(({ items }) => items.length > 0);
/** Nor words for a quote: `from` stands on its card, and `source` tells the model. */
const canQuote = ({ words }) =>
  [words.quote, words.comment, words.attach, words.from, words.source].every(isText);

const itemKey = (section, nth) => `item-${section}-${nth}`;

/** What the chip shows, one after the other: every item of every section, in the panel's order. */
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

/** The catch-up in the data, or null: damaged or unknown data show nothing. */
const readPanel = (metadata) => {
  const data = metadata?.workitCatchUp;
  const known =
    data?.version === VERSION &&
    isText(data.title) &&
    isText(data.words?.close) &&
    Array.isArray(data.sections) &&
    data.sections.every(isSection);
  return known ? data : null;
};

// The only words here: the app lists the command before any data came.
const COMMAND = {
  en: { title: "Workit: show the catch-up", failed: "Workit cannot tell now what is open." },
  es: { title: "Workit: mostrar el resumen", failed: "Workit no puede decir ahora qué está abierto." },
  pt: { title: "Workit: mostrar o resumo", failed: "O Workit não consegue dizer agora o que está aberto." },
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
    // Not a prompt's: whoever writes one could make it look like Workit's.
    const data = item?.type === "synthetic" ? readPanel(item.payload?.metadata) : null;
    if (!data || !isText(sessionID) || !isText(id) || seen.Get().includes(id)) return;
    seen.Set([...seen.Get(), id]);
    open.Set({ ...open.Get(), [sessionID]: { ...data, id } });
  });
  const isSmall = (data) => canFold(data) && (data.small ?? small.Get());
  /** The item to show in the panel that the chip opens: the `id` of the panel and the item's key. */
  let target = null;
  const put = (sessionId, data) => open.Set({ ...open.Get(), [sessionId]: data });
  // `small`: this panel alone, whatever the person chose for all.
  Composer.Submitted.Connect(({ sessionId }) => {
    const data = open.Get()[sessionId];
    if (!data) return;
    if (data.waiting > 0 && canFold(data)) put(sessionId, { ...data, small: true, sent: true });
    else close(sessionId);
  });

  // The server part says what is open now: all of it for the command, and what
  // is left of an open panel when a turn ended.
  const Sessions = ctx.GetService("Sessions");
  const ask = async (sessionID, left) => {
    const directory = Sessions.Get(sessionID)?.directory;
    const answer = await Server.RpcAsync("workit", "catchUp", { sessionID, left }, { directory });
    return answer.ok ? readPanel(answer.json?.output ?? answer.json) : null;
  };
  const busy = {};
  Sessions.Changed.Connect(async ({ id, busy: works }) => {
    const ended = busy[id] && !works;
    busy[id] = works;
    const asked = open.Get()[id]?.id;
    if (!ended || !asked) return;
    const next = await ask(id, true);
    const last = open.Get()[id];
    // Closed meanwhile, or another panel came.
    if (!next || last?.id !== asked) return;
    if (last.sent && isSmall(last) && !(next.waiting > 0)) return close(id);
    // Its items move up: the one that was pointed out may be another now.
    target = null;
    put(id, { ...last, ...next });
  });
  const command = COMMAND[ctx.GetService("App").Locale().slice(0, 2)] ?? COMMAND.en;
  ctx.AddCommand({
    id: "catch-up",
    title: command.title,
    slash: { name: "workit-catch-up" },
    requiresSession: true,
    // A subagent's session has no message box, so no place for the panel.
    enabled: () => Composer.Active(),
    run: async () => {
      const id = Sessions.Routed()?.id;
      if (!id) return;
      const data = await ask(id, false);
      if (data) put(id, { ...data, id: `asked-${Date.now()}`, small: false });
      else ctx.GetService("Toast").Info(command.failed);
    },
  });

  // Messages that wait stand between the strip and the chip's own place.
  const inbox = ctx.CreateSignal();
  Server.OnEvent("session.inbox.").Connect((event) => {
    if (open.Get()[event.data?.sessionID]) inbox.Fire();
  });
  const queued = (sessionId) =>
    Server.Resource(`/api/session/${sessionId}/inbox`, inbox.Version()).json?.data?.some?.(
      ({ delivery }) => delivery === "queue",
    ) === true;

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

  // What the chip shows. `over`: how much of the text does not fit; `gone`: how
  // much of that went by. One timer at most, and none while it stands still.
  const App = ctx.GetService("App");
  const start = (id, rows, panel) => ({
    id,
    rows,
    panel,
    at: 0,
    turn: 0,
    rounds: 0,
    over: 0,
    gone: 0,
    run: null,
  });
  let line = start("", []);
  let width = 0;
  let timer = null;
  let drawn = false;
  const halts = { pointer: false, person: false, hidden: false, inactive: false };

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
  const tight = () => width > 0 && width < LEGIBLE;
  const calm = () => line.rounds >= ROUNDS && !App.ReducedMotion();
  /** Seconds until the next step; null when there is none. */
  const wait = () => {
    const { rows, at, rounds, over, run } = line;
    if (!rows.length || Object.values(halts).some(Boolean)) return null;
    if (run) return run.seconds;
    if (tight() || calm()) return rows.length < 2 ? null : LEAST;
    // One item alone goes by once if it is long, and then stands.
    if (rows.length < 2 && (over === 0 || rounds > 0)) return null;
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
    // Nobody sees the chip now: another page or session. Drawing it goes on from here.
    if (!drawn) return;
    drawn = false;
    const { at, over, gone, run } = line;
    if (run) line = { ...line, gone: over, run: null };
    else if (gone >= over || tight() || calm()) {
      const rounds = line.rounds + (at + 1 === line.rows.length ? 1 : 0);
      go(at + 1);
      line = { ...line, rounds };
    }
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
    changed.Fire();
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
  ctx.FocusChanged.Connect((active) => halt("inactive", !active));
  App.ReducedMotionChanged.Connect(() => {
    line = { ...line, gone: 0, run: null };
    plan();
    changed.Fire();
  });
  const choose = (sessionId, value) => {
    const { small: _own, ...data } = open.Get()[sessionId];
    put(sessionId, data);
    small.Set(value);
  };
  const fold = (sessionId) => {
    target = null;
    choose(sessionId, true);
    // The person goes on typing.
    Composer.Focus();
  };
  const unfold = (sessionId) => {
    cancel();
    halts.pointer = false;
    const { section, nth } = line.rows[line.at];
    target = { panel: line.panel, key: itemKey(section, nth) };
    choose(sessionId, false);
    task.spawn(async () => {
      await task.wait();
      ctx.GetService("Layout").Focus(itemKey(section, nth));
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

  /** The ground of the app's own chips, which stand out from the dark. */
  const ground = () => (themeKey().endsWith(":true") ? "surface-1" : "bg-base");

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

  const itemRow = (item, key, aimed, quote) =>
    ui.row(
      {
        key,
        role: "listitem",
        w: "full",
        hoverGroup: true,
        ...(aimed ? { focusable: true, radius: 4, fill: "surface-hover" } : {}),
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
  const sectionRow = ({ name, items }, section, aim, quoted) =>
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
        items.map((item, nth) => {
          const key = itemKey(section, nth);
          return itemRow(item, key, key === aim, quoted(item, section, nth));
        }),
      ),
    ]);

  // The app has no word on what is selected, so an item is quoted as a whole. The
  // box is made like the one that the app opens for a selection in the
  // conversation. The app's quote card takes no comment from a plugin; its note
  // card does, so with a comment the quote stands under it on one of those.
  const Popover = ctx.GetService("Popover");
  const comment = ctx.CreateEditor("");
  comment.KeyPressed.Connect(() => Popover.Close());
  const attach = ({ text, words }) => {
    const own = comment.Text().trim();
    Popover.Close();
    if (own)
      Composer.AttachNote({
        title: words.source,
        text: `${own}\n\n${text.replace(/^/gmu, "> ")}`,
      });
    else Composer.AttachQuote({ text, label: words.from, source: words.source });
    comment.SetText("");
    task.defer(() => Composer.Focus());
  };
  ctx.AddPopover({
    id: "quote",
    width: QUOTE_WIDTH,
    render: (view, { data }) => {
      const done = view.Handler(() => attach(data));
      return ui.col(
        {
          w: QUOTE_WIDTH,
          px: 12,
          pt: 12,
          pb: 8,
          gap: 8,
          fill: ground(),
          radius: 8,
          shadow: "floating",
        },
        [
          ui.row({ w: "full", gap: 10 }, [
            ui.box({ w: 2, radius: 1, fill: "border-base" }),
            ui.text(data.text.replaceAll("\n", " "), {
              grow: 1,
              shrink: true,
              minW: 0,
              size: 13,
              color: "text-base",
              wrap: true,
              maxLines: 2,
            }),
          ]),
          ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.field({
              key: "comment",
              editor: comment,
              variant: "bare",
              // Of its own the field only gives up the keyboard, and the box stays.
              keys: ["Escape"],
              label: data.words.comment,
              placeholder: data.words.comment,
              grow: 1,
              onSubmit: done,
            }),
            control("attach", icon("check"), data.words.attach, done),
          ]),
        ],
      );
    },
  });
  const quoteOf = (view, data) =>
    canQuote(data) && Composer.Quotable()
      ? ({ text, note }, section, nth) =>
          control(
            `quote-${section}-${nth}`,
            icon("comment"),
            data.words.quote,
            view.Handler(() => {
              comment.SetText("");
              Popover.Open({
                id: "quote",
                anchorKey: itemKey(section, nth),
                triggerKey: `quote-${section}-${nth}`,
                align: "end",
                gap: 4,
                data: { text: [text, note].filter(Boolean).join("\n"), words: data.words },
              });
            }),
            { pin: { top: -3, right: 0 }, revealOnHover: true },
          )
      : () => null;

  const closer = (words, onPress) =>
    control("close", icon("close"), words.close, onPress, words.back ? { help: words.back } : {});

  const panel = (view, data, dismiss, sessionId) =>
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
            ? control("fold", icon("collapse"), data.words.fold, view.Handler(() => fold(sessionId)))
            : null,
          closer(data.words, view.Handler(dismiss)),
        ]),
        data.sections.length === 0 ? null : ui.col(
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
              data.sections.map((section, at) =>
                sectionRow(
                  section,
                  at,
                  target?.panel === data.id ? target.key : null,
                  quoteOf(view, data),
                ),
              ),
            ),
          ],
        ),
      ],
    );

  /** The text in the chip: it stands, goes by, or stands where it was stopped. */
  const moving = ({ rows, at, over, gone, run, turn }) => {
    const text = ui.text(rows[at].text, { key: "text", size: 13, color: INK, noWrap: true });
    if (calm())
      return ui.text(rows[at].text, {
        key: "cut",
        w: "full",
        size: 13,
        color: INK,
        noWrap: true,
        truncate: true,
      });
    if (gone === 0 && !run) return text;
    const slide = run && {
      loop: `slide:${run.seconds / CUT}:${(gone - over) / MOVER}:0`,
    };
    return ui.row({ key: "gone", w: MOVER, shrink: false, offset: { x: -gone, y: 0 } }, [
      ui.row({ key: `run${turn}:${gone}`, w: MOVER, shrink: false, ...slide }, [text]),
    ]);
  };

  /** How wide the text's part is, read off something that is wider. */
  const ruler = (handlers) =>
    ui.row(
      {
        key: "ruler",
        pin: { left: 0, right: 0, bottom: 0 },
        h: 1,
        opacity: 0,
        scrollX: true,
        onScroll: handlers.Handler(({ maxX }) => {
          const found = RULER - maxX;
          if (found === width) return;
          width = found;
          plan();
          changed.Fire();
        }),
      },
      [ui.box({ w: RULER, h: 1, shrink: false })],
    );

  /** A text that goes on beyond the chip fades there; without the color it is cut. */
  const fade = (side, angle) => {
    try {
      const color = ctx.GetService("Theme").Resolve(ground()).slice(0, 7);
      return ui.box({
        key: side,
        w: FADE,
        h: ROW - 6,
        pin: { [side]: 0, top: 0 },
        gradient: [ui.hex(color), ui.hex(`${color}00`)],
        angle,
      });
    } catch {
      return null;
    }
  };

  const HEAD = { size: 13, weight: "semibold", color: INK };
  const chip = (view, data, dismiss, sessionId) => {
    const { rows, at, turn, over, gone, run } = line;
    const { name, place, text } = rows[at];
    const still = App.ReducedMotion();
    const tall = (node) => ui.row({ h: ROW, center: true }, [node]);
    return ui.frame(
      {
        key: "chip",
        role: "region",
        label: data.title,
        w: "full",
        h: ROW,
        fill: ground(),
        shadow: "raised",
        radius: 8,
        keys: ["Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"],
        onKey: view.Handler(({ keyName }) => {
          if (keyName === "Escape") return dismiss();
          go(at + (keyName === "ArrowUp" || keyName === "ArrowLeft" ? -1 : 1));
          // Whoever goes by hand reads on; the pause button lets it go on.
          halts.person = true;
          line = { ...line, rounds: 0 };
          plan();
          changed.Fire();
        }),
        onHover: view.Handler(({ entered }) => halt("pointer", entered === true)),
      },
      [
        ui.row({ key: "in", w: "full", h: ROW, pr: 5, align: "start" }, [
          ui.row(
            {
              key: "line",
              role: "button",
              label: `${name} ${place}: ${text}`,
              help: data.words.unfold,
              focusable: true,
              grow: 1,
              shrink: true,
              minW: 0,
              h: ROW - 6,
              m: 3,
              px: 7,
              radius: 5,
              onPress: view.Handler(() => unfold(sessionId)),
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
                  // The place stays, however narrow it gets.
                  ui.row({ shrink: true, minW: 0, gap: 4 }, [
                    ui.text(name, { ...HEAD, shrink: true, minW: 0, truncate: true }),
                    ui.text(place, { ...HEAD, noWrap: true, tabular: true }),
                  ]),
                  ui.row({ key: "part", w: 0, grow: 1, shrink: true, minW: 0, h: ROW - 6 }, [
                    ui.row(
                      {
                        key: "view",
                        w: "full",
                        h: ROW - 6,
                        align: "center",
                        ...(calm()
                          ? {}
                          : {
                              scrollX: true,
                              onScroll: view.Handler(({ maxX }) => measured(turn, maxX)),
                            }),
                      },
                      [tight() ? null : moving(line)],
                    ),
                    ruler(view),
                    !tight() && (run || gone > 0) ? fade("left", 90) : null,
                    !tight() && (run || gone < over) ? fade("right", 270) : null,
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
              view.Handler(() => {
                line = { ...line, rounds: 0 };
                halt("person", !halts.person);
              }),
            ),
          ),
          tall(closer(data.words, view.Handler(dismiss))),
        ]),
      ],
    );
  };

  /** In the app's strip, without a height of its own; under messages that wait, in a row of its own. */
  const inStrip = (waits, node) =>
    ui.row({ key: "small", w: "full", h: waits ? ROW : 0, ...(waits ? { mt: 20, mb: 8 } : {}) }, [
      ui.row({ key: "place", w: SHARE_OF_ROW, h: ROW, pin: { right: 0, bottom: waits ? 0 : GAP } }, [
        node,
      ]),
    ]);

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, props) => {
      const data = open.Get()[props.sessionId];
      const dismiss = () => {
        cancel();
        close(props.sessionId);
      };
      const folded = data !== undefined && isSmall(data);
      if (folded) {
        const id = `${data.id}:${JSON.stringify(data.sections)}`;
        if (line.id !== id) {
          cancel();
          const rows = rowsOf(data);
          if (line.panel === data.id) {
            // The same panel with less in it: the person reads on where they are.
            const text = line.rows[line.at]?.text;
            const at = rows.findIndex((each) => each.text === text);
            line = { ...line, id, rows, rounds: 0 };
            if (at < 0) go(0);
            else line = { ...line, at };
          } else {
            // Nor does the last chip's pointer or pause hold this one.
            Object.assign(halts, { pointer: false, person: false });
            line = start(id, rows, data.id);
          }
        }
        drawn = true;
        // Only when there is a step to come: a deferred call draws again.
        if (!timer && wait() !== null) task.defer(plan);
      } else {
        // A chip that goes from under the pointer does not say that it left.
        halts.pointer = false;
      }
      const waits = folded && queued(props.sessionId);
      const version = [props.sessionId, themeKey(), open, small, changed]
        .map((each) => each?.Version?.() ?? each)
        .concat(waits, Composer.Quotable())
        .join(":");
      return view.Memo("catch-up", version, () =>
        !data
          ? null
          : folded
            ? inStrip(waits, chip(view, data, dismiss, props.sessionId))
            : panel(view, data, dismiss, props.sessionId),
      );
    },
  });
});
