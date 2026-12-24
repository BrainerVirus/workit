// The catch-up as a panel right above the message box of OpenCode Desktop
// (docs/specs/catch-up-panel.md): tabs at its foot, their content above them, or
// small, the same bar alone, with one text after the other beside the tabs. It
// draws what the message brings and holds no words and no rules of Workit: the
// app asks the person again after each change here, which is also why no
// formatter touches this file.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 2;

// Times are in seconds, lengths in points.
const BAR = 40;
const TAB = 28;
const SIDE = 6;
const RADIUS = 10;
/** The content's height at most, and its share of the window's; what is longer scrolls. */
const TALL = 264;
const SHARE = 0.4;
/** A window less wide than this has closer tabs and nothing beside them. */
const NARROW = 560;
/** How long the panel takes to its new height, the light to a tab, and a sign to fill. */
const GROW = 0.24;
const LIGHT = 0.1;
const FILL_UP = 0.24;
/** Without a word of the app on the height it stands at once. */
const NO_WORD = 0.3;
/** Opened after this, it asks for the newest. */
const OLD = 30;

/** A server part that does not answer at the start is asked so many times, so far apart. */
const TRIES = 4;
const AGAIN = 5;
/** So often it looks whether a card is still in the message, only while there is one. */
const WATCH = 2;

/** How long a text stands at least, and the letters a person reads in a second. */
const LEAST = 4;
const LETTERS = 15;
/** A text longer than its room: how fast it goes by, and how long its start and its end stand. */
const SPEED = 80;
const REST = 1.3;
/** So many rounds with motion, which costs the battery: later a long text stands, cut, and each comes at once. */
const ROUNDS = 1;
/** The app's `slide` starts again when it is over; it is taken off at this part of it, 0.4% before the end. */
const CUT = 0.96;
/** `slide` counts in widths of what it moves. */
const MOVER = 100;
/** Without movement a long text goes on by what is in view, less this. */
const OVERLAP = 40;
/** Wider and higher than any room: how far it scrolls tells how large the room is. */
const RULER = 4000;
/** Less room than this shows no text worth moving. */
const LEGIBLE = 60;
const FADE = 16;
const QUOTE_WIDTH = 320;
const WIDEST = 160;

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isMaybeList = (value, isOne) =>
  value === undefined || (Array.isArray(value) && value.every(isOne));
const isAct = (act) => isText(act?.label) && isText(act.say) && isMaybeText(act.card);
const isItem = (item) =>
  isText(item?.id) &&
  isText(item.text) &&
  [item.sign, item.note, item.meta, item.quote].every(isMaybeText) &&
  isMaybeList(item.acts, isAct);
const isTab = (tab) =>
  [tab?.id, tab?.name, tab?.none].every(isText) &&
  [tab.count, tab.more].every(isMaybeText) &&
  Array.isArray(tab.items) &&
  tab.items.every(isItem) &&
  Array.isArray(tab.roll) &&
  tab.roll.every((each) => isText(each?.text));
const WORDS = [
  "small",
  "open",
  "pause",
  "resume",
  "reply",
  "takeBack",
  "settled",
  "comment",
  "attach",
  "mine",
  "from",
  "source",
];

/** The catch-up in the data, or null: damaged or unknown data show nothing. */
const readPanel = (metadata) => {
  const data = metadata?.workitCatchUp;
  const known =
    data?.version === VERSION &&
    isText(data.title) &&
    isText(data.away) &&
    WORDS.every((word) => isText(data.words?.[word])) &&
    Array.isArray(data.tabs) &&
    data.tabs.length > 0 &&
    data.tabs.every(isTab);
  return known ? data : null;
};

/** A link to a page of the repository's own forge, or null: nothing else is ever opened. */
const linkOf = ({ link }, { forge }) =>
  isText(link?.label) &&
  isText(link.url) &&
  isText(forge) &&
  /^https?:\/\/[^\s\\@/]+\/$/iu.test(forge) &&
  link.url.startsWith(forge) &&
  !/[\s\\@]/u.test(link.url)
    ? link
    : null;

/** The app breaks a line only between words: a longer one, an address say, gets places to break at. */
const LONGEST = 24;
const PIECE = 8;
const BREAK = "\u200B";
const breakable = (text) =>
  text.replace(/\S+/gu, (word) => {
    const letters = Array.from(word);
    return letters.length <= LONGEST
      ? word
      : letters.map((letter, at) => (at > 0 && at % PIECE === 0 ? BREAK + letter : letter)).join("");
  });

const isEmpty = ({ tabs }) => tabs.every(({ items }) => items.length === 0);
const rowsOf = ({ tabs }) =>
  tabs.flatMap(({ id, roll }) => roll.map(({ text }) => ({ tab: id, text })));
/** The same texts but for their numbers: a time that went on is nothing new. */
const gist = (rows) => rows.map(({ text }) => text.replace(/\d+/gu, "")).join("\n");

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
  const App = ctx.GetService("App");
  // In memory and shared by the app's windows.
  const open = Store.Memory("open", {});
  const seen = Store.Memory("seen", []);
  /** Saved with the app: small or not, it stays as the person left it. */
  const small = Store.Value("small", false);
  const changed = ctx.CreateSignal();
  const still = () => App.ReducedMotion();
  let windowHeight = 800;
  let windowWidth = 1280;

  const put = (sessionId, data) => open.Set({ ...open.Get(), [sessionId]: data });

  Server.OnEvent("session.inbox.enqueued").Connect((event) => {
    const { sessionID, inboxID: id, item } = event.data ?? {};
    // Not a prompt's: whoever writes one could make it look like Workit's.
    const data = item?.type === "synthetic" ? readPanel(item.payload?.metadata) : null;
    if (!data || !isText(sessionID) || !isText(id) || seen.Get().includes(id)) return;
    seen.Set([...seen.Get(), id]);
    put(sessionID, { ...data, id, since: Date.now() });
  });

  // The server part says what is open now: all of it for the command, and the
  // newest of the panel that is there when a turn ended or the person looks.
  const Sessions = ctx.GetService("Sessions");
  const ask = async (sessionID, left) => {
    const directory = Sessions.Get(sessionID)?.directory;
    const answer = await Server.RpcAsync("workit", "catchUp", { sessionID, left }, { directory });
    return answer.ok ? readPanel(answer.json?.output ?? answer.json) : null;
  };
  const renew = async (sessionId) => {
    const asked = open.Get()[sessionId]?.id;
    if (!asked) return;
    const next = await ask(sessionId, true);
    const last = open.Get()[sessionId];
    // Another panel came meanwhile.
    if (next && last?.id === asked) put(sessionId, { ...last, ...next, since: Date.now() });
  };
  // After a start of the app nothing is in memory: a session gets what there is to
  // show each time it is opened, and when a turn in it ends, as long as it has no
  // bar. The server part may not be there yet.
  let shownNow;
  const seek = async (sessionId, left = TRIES) => {
    const data = await ask(sessionId, true).catch(() => null);
    if (open.Get()[sessionId]) return;
    if (data && !isEmpty(data)) {
      const now = Date.now();
      put(sessionId, { ...data, id: `back-${now}`, since: now });
    } else if (!data && left > 1) task.delay(AGAIN, () => void seek(sessionId, left - 1));
  };
  const busy = {};
  Sessions.Changed.Connect(async ({ id, busy: works }) => {
    const ended = busy[id] && !works;
    busy[id] = works;
    if (!ended) return;
    if (open.Get()[id]) await renew(id);
    // Nothing was there until now; another session is asked for when it is opened.
    else if (id === shownNow && Composer.Active()) await seek(id, 1);
  });
  const look = (sessionId) => {
    if (Date.now() - open.Get()[sessionId].since > OLD * 1000) void renew(sessionId);
  };

  // What of a panel is in the message now, by item: the card's id, and the item
  // itself, for one that is answered elsewhere meanwhile.
  const given = {};
  const keyOf = (sessionId, item) => `${sessionId}\n${item}`;
  const isAgreed = (sessionId, item) => given[keyOf(sessionId, item)]?.main === true;
  /**
   * The tabs as they are drawn: a question that was agreed to stays, but no more
   * in the count and the texts; one that is no longer in the data stays as long
   * as its card. A count that is not a plain number ("1/3") is the data's alone.
   */
  const openTabs = ({ tabs, words }, sessionId) =>
    tabs.map((tab) => {
      const has = (id) => tab.items.some((item) => item.id === id);
      const settled = Object.entries(given)
        .filter(([key, { tab: of, item }]) =>
          of === tab.id && key === keyOf(sessionId, item.id) && !has(item.id))
        .map(([, { item }]) => ({ ...item, note: words.settled, meta: undefined, struck: true, settled: true }));
      const agreed = tab.items.filter(({ id }) => isAgreed(sessionId, id)).length;
      if (agreed + settled.length === 0) return tab;
      return {
        ...tab,
        count: /^\d+$/u.test(tab.count ?? "") ? String(Math.max(0, tab.count - agreed) || "") : tab.count,
        items: [...settled, ...tab.items],
        roll: tab.roll.filter(({ item }) => !isAgreed(sessionId, item)),
        ...(tab.first > 0 ? { first: tab.first + settled.length } : {}),
      };
    });
  // No event tells that the person took a card out of the message, but the app
  // changes nothing on one that is gone, and says so. It knows only the cards of
  // the session on the screen.
  let watch = null;
  const tidy = () => {
    watch = null;
    const keys = Object.keys(given);
    const here = Composer.Active() && Sessions.Routed()?.id === shownNow;
    const gone = keys.filter((key) =>
      here && key.startsWith(keyOf(shownNow, "")) && Composer.UpdateAttachment(given[key].card, {}) === false);
    for (const key of gone) delete given[key];
    if (gone.length > 0) changed.Fire();
    if (keys.length > gone.length) watch = task.delay(WATCH, tidy);
  };
  Composer.Submitted.Connect(({ sessionId }) => {
    const data = open.Get()[sessionId];
    if (!data) return;
    const tabs = openTabs(data, sessionId).map((tab) => ({
      ...tab,
      items: tab.items.filter(({ id, settled }) => !settled && !isAgreed(sessionId, id)),
    }));
    for (const key of Object.keys(given))
      if (key.startsWith(keyOf(sessionId, ""))) delete given[key];
    put(sessionId, { ...data, tabs });
    changed.Fire();
  });

  const command = COMMAND[App.Locale().slice(0, 2)] ?? COMMAND.en;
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
      if (!data) return ctx.GetService("Toast").Info(command.failed);
      const now = Date.now();
      put(id, { ...data, id: `asked-${now}`, since: now, asked: true });
      if (small.Get()) unfold(id);
    },
  });

  // The only slot that says how large the window is; it draws nothing.
  ctx.AddSlot({
    id: "size",
    at: "window.overlay",
    render: (_view, { width = windowWidth, height = windowHeight }) => {
      if (height !== windowHeight || width !== windowWidth) {
        windowHeight = height;
        windowWidth = width;
        task.defer(() => {
          plan();
          changed.Fire();
        });
      }
      return null;
    },
  });

  // Small, the bar shows one text after the other. `over`: how much of it does
  // not fit; `gone`: how much of that went by. One timer at most, and none while
  // it stands still.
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
  let room = 0;
  let timer = null;
  let drawn = false;
  const halts = { pointer: false, person: false, hidden: false, inactive: false };

  const cancel = () => {
    if (timer) task.cancel(timer);
    timer = null;
  };
  const go = (at) => {
    const { rows, turn } = line;
    line = { ...line, at: at % rows.length, turn: turn + 1, over: 0, gone: 0, run: null };
  };
  const narrow = () => windowWidth < NARROW;
  const tight = () => room > 0 && room < LEGIBLE;
  /** A narrow window has no room for the texts: nothing rolls, and the light stays. */
  const rolls = () => small.Get() && line.rows.length > 0 && !narrow();
  const calm = () => line.rounds >= ROUNDS && !still();
  /** Seconds until the next step; null when there is none. */
  const wait = () => {
    const { rows, at, rounds, over, run } = line;
    if (!rolls() || Object.values(halts).some(Boolean)) return null;
    if (run) return run.seconds;
    if (tight() || calm()) return rows.length < 2 ? null : LEAST;
    // One text alone goes by once if it is long, and then stands.
    if (rows.length < 2 && (over === 0 || rounds > 0)) return null;
    if (over > 0 && !still()) return REST;
    const letters = rows[at].text.length;
    const shown = over > 0 && room > 0 ? room / (room + over) : 1;
    return Math.max(LEAST, (letters * shown) / LETTERS);
  };
  const plan = () => {
    cancel();
    const seconds = wait();
    if (seconds !== null) timer = task.delay(seconds, step);
  };
  const step = () => {
    timer = null;
    // Nobody sees the bar now: another page or session. Drawing it goes on from here.
    if (!drawn) return;
    drawn = false;
    const { at, over, gone, run } = line;
    if (run) line = { ...line, gone: over, run: null };
    else if (gone >= over || tight() || calm()) {
      const rounds = line.rounds + (at + 1 === line.rows.length ? 1 : 0);
      go(at + 1);
      line = { ...line, rounds };
    }
    else if (still())
      line = { ...line, gone: Math.min(over, gone + Math.max(OVERLAP, room - OVERLAP)) };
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
    // Big, nothing rolls.
    if (!small.Get()) return;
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
    if (small.Get()) plan();
    changed.Fire();
  });
  const roll = (data, sessionId) => {
    const rows = rowsOf(data);
    const id = `${data.id}:${JSON.stringify(rows)}`;
    if (line.id !== id) {
      cancel();
      if (line.panel === data.id) {
        // The same panel, newer: the person reads on where they are.
        const { rows: before, at, rounds } = line;
        const same = rows.findIndex(({ text }) => text === before[at]?.text);
        line = { ...line, id, rows, rounds: gist(rows) === gist(before) ? rounds : 0 };
        if (same < 0) go(0);
        else line = { ...line, at: same };
      } else {
        // Nor does the last one's pause hold this one, or a pointer on another session's.
        halts.person = false;
        if (line.sessionId !== undefined && line.sessionId !== sessionId) halts.pointer = false;
        line = { ...start(id, rows, data.id), sessionId };
      }
    }
    drawn = true;
    // Only when there is a step to come: a deferred call draws again.
    if (!timer && wait() !== null) task.defer(plan);
  };

  /** Own frames, for what the app does not move by itself: `draw` gets 0 to 1, soon near the end. */
  const frames = (seconds, draw, done) =>
    task.spawn(async () => {
      for (let part = 0; part < 1; part += (await task.wait()) / seconds) {
        if (draw(1 - (1 - part) ** 4) === false) return;
        changed.Fire();
      }
      done();
      changed.Fire();
    });

  // The panel's height while it changes; null: as high as what is in it. The
  // app says how high the new content is once it is drawn (`tall`).
  let moving = null;
  let moves = 0;
  let body = 0;
  const glide = (to) => {
    const own = moving;
    const from = own.height;
    own.waits = false;
    frames(
      GROW,
      (part) => {
        if (moving !== own) return false;
        own.height = from + (to - from) * part;
        own.part = part;
        return true;
      },
      () => {
        moving = null;
      },
    );
  };
  /** From the height it has now to that of what comes: to the bar alone, or `opens` from there. */
  const move = (from, { folds = false, opens = false } = {}) => {
    moves += 1;
    if (still() || (folds && body === 0)) {
      moving = null;
      return;
    }
    const own = { height: from, folds, turns: folds || opens, part: 0, waits: true };
    moving = own;
    if (folds) glide(BAR);
    else
      task.delay(NO_WORD, () => {
        if (moving !== own || !own.waits) return;
        moving = null;
        changed.Fire();
      });
  };
  const height = () => moving?.height ?? (small.Get() ? BAR : body + BAR);
  const tall = (found) => {
    if (found <= BAR) return;
    body = found - BAR;
    if (moving?.waits) glide(found);
  };

  /** The tab that each session's panel shows: the person's choice, or the first one with something in it. */
  const chosen = {};
  let way = 1;
  const tabOf = (data, sessionId) => {
    const own = chosen[sessionId];
    const { tabs } = data;
    return (
      (own?.panel === data.id && tabs.find(({ id }) => id === own.tab)) ||
      tabs.find(({ items }) => items.length > 0) ||
      tabs[0]
    );
  };
  const choose = (sessionId, tab) => {
    const data = open.Get()[sessionId];
    const at = (id) => data.tabs.findIndex((each) => each.id === id);
    way = at(tab) < at(tabOf(data, sessionId).id) ? -1 : 1;
    chosen[sessionId] = { panel: data.id, tab };
  };
  const fold = () => {
    move(height(), { folds: true });
    small.Set(true);
    // The person goes on typing.
    Composer.Focus();
  };
  const unfold = (sessionId, tab) => {
    cancel();
    if (tab) choose(sessionId, tab);
    move(height(), { opens: true });
    small.Set(false);
    changed.Fire();
  };
  const pick = (sessionId, tab) => {
    if (small.Get()) unfold(sessionId, tab);
    else if (tabOf(open.Get()[sessionId], sessionId).id !== tab) {
      choose(sessionId, tab);
      move(height());
      changed.Fire();
    }
    look(sessionId);
  };
  /** The tabs of which the person wants to see all. */
  const whole = {};

  /** The theme in use: what is drawn keeps its colors until the memo's version changes. */
  const themeKey = () => {
    try {
      const Theme = ctx.GetService("Theme");
      return `${Theme.Current().id}:${Theme.IsDark()}`;
    } catch {
      return "";
    }
  };
  const isDark = () => themeKey().endsWith(":true");
  /** The ground of the app's own message box and chips, which stand out from the dark. */
  const ground = () => (isDark() ? "surface-1" : "bg-base");

  // The signs of the app's own todo list: a ring, half full, full (16 points).
  const RING = { kind: "circle", center: [8, 8], radius: 6.5, strokeWidth: 1 };
  const HALF = "M8 4a4 4 0 0 0 0 8V4Z";
  /** A disc of 4 points, so much of it, from the top on. */
  const disc = (part) => {
    if (part >= 1) return { kind: "circle", center: [8, 8], radius: 4 };
    const angle = 2 * Math.PI * part - Math.PI / 2;
    const [x, y] = [8 + 4 * Math.cos(angle), 8 + 4 * Math.sin(angle)];
    return { kind: "path", d: `M8 8V4A4 4 0 ${part > 0.5 ? 1 : 0} 1 ${x} ${y}Z` };
  };
  const drawnSign = (color, ...fills) =>
    ui.canvas({
      w: 16,
      h: 16,
      shrink: false,
      viewBox: [16, 16],
      shapes: [{ ...RING, stroke: color }, ...fills.map((shape) => ({ ...shape, fill: color }))],
    });
  const signOf = ({ sign }, part) => {
    if (part !== undefined) return drawnSign("icon-weak", ...(part > 0 ? [disc(part)] : []));
    if (sign === "run") return ui.icon("run", { size: 16, color: "icon-base" });
    if (sign === "work") return drawnSign("status-warning", { kind: "path", d: HALF });
    if (sign === "done") return drawnSign("icon-weak", disc(1));
    if (sign === "bad")
      return drawnSign(
        "status-danger",
        { kind: "rect", rect: [7.4, 4.6, 1.2, 4.2] },
        { kind: "rect", rect: [7.4, 10, 1.2, 1.2] },
      );
    if (sign === "open") return drawnSign("icon-weaker");
    return ui.box({ w: 16, h: 16, shrink: false });
  };

  // An item is quoted as a whole. The app's quote card takes no comment from a
  // plugin; its note card does, so with a comment the quote stands under it.
  const Popover = ctx.GetService("Popover");
  const comment = ctx.CreateEditor("");
  comment.KeyPressed.Connect(() => Popover.Close());
  const quoteText = ({ quote, text, note }) => quote ?? [text, note].filter(Boolean).join("\n");
  /** The app's card shows the start of the text, and the title under it. */
  const attach = (text, title) => Composer.AttachNote({ title, text });
  const reply = ({ text, words }) => {
    const own = comment.Text().trim();
    Popover.Close();
    if (own) attach(`${text}\n\n${words.mine}: ${own}`, words.source);
    else Composer.AttachQuote({ text, label: words.from, source: words.source });
    comment.SetText("");
    task.defer(() => Composer.Focus());
  };
  /** Into the message, never sent: the item, and under it what the button says. */
  const give = (sessionId, item, { label, card: name, say, main }, words) => {
    const card = attach(`${item.text}\n${say}`, `${name ?? label} · ${words.from}`);
    if (!card) return;
    const { id: tab } = open.Get()[sessionId].tabs.find(({ items }) => items.some(({ id }) => id === item.id));
    const own = { card, main: main === true, part: still() ? 1 : 0, item, tab };
    given[keyOf(sessionId, item.id)] = own;
    watch ??= task.delay(WATCH, tidy);
    if (!still())
      frames(
        FILL_UP,
        (part) => {
          own.part = part;
        },
        () => {
          own.part = 1;
        },
      );
    changed.Fire();
    Composer.Focus();
  };
  const takeBack = (sessionId, item) => {
    const key = keyOf(sessionId, item.id);
    Composer.DetachAttachment(given[key].card);
    delete given[key];
    changed.Fire();
  };
  ctx.AddPopover({
    id: "quote",
    width: QUOTE_WIDTH,
    render: (view, { data }) => {
      const done = view.Handler(() => reply(data));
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
            ui.iconButton({
              key: "attach",
              icon: "check",
              size: "small",
              label: data.words.attach,
              help: data.words.attach,
              onPress: done,
            }),
          ]),
        ],
      );
    },
  });

  const linkNode = (view, link) =>
    ui.row(
      {
        key: "link",
        role: "link",
        label: `${link.label}. ${link.help ?? ""}`,
        help: isText(link.help) ? link.help : link.url,
        focusable: true,
        cursor: "pointer",
        shrink: false,
        h: 20,
        px: 5,
        my: -2,
        mr: -5,
        py: 2,
        radius: 4,
        hover: "surface-hover",
        hoverGroup: true,
        onPress: view.Handler(() => ctx.GetService("System").OpenExternal(link.url)),
      },
      [
        ui.text(link.label, {
          size: 13,
          lineHeight: 16,
          color: "text-muted",
          hoverGroupColor: "text-interactive",
          tabular: true,
          truncate: true,
          maxW: WIDEST,
        }),
      ],
    );

  /** What can be done with an item: its own buttons and a reply, or only a sign for a reply. */
  const actsOf = (view, item, data, sessionId, mark) => {
    const { words } = data;
    if (mark)
      return ui.button({
        key: "back",
        text: words.takeBack,
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => takeBack(sessionId, item)),
      });
    if (!Composer.Quotable() || item.sign === "none") return null;
    const answer = view.Handler(() => {
      comment.SetText("");
      Popover.Open({
        id: "quote",
        anchorKey: `item-${item.id}`,
        triggerKey: `reply-${item.id}`,
        align: "end",
        gap: 4,
        data: { text: quoteText(item), words },
      });
    });
    const acts = item.acts ?? [];
    // What waits for the person shows its buttons, the rest under the pointer.
    const always = acts.some(({ main }) => main) || (acts.length === 0 && item.quote !== undefined);
    const buttons = [
      ...acts.map((act, nth) =>
        ui.button({
          key: `act-${nth}-${item.id}`,
          text: act.label,
          size: "small",
          ...(act.main ? {} : { variant: "ghost" }),
          onPress: view.Handler(() => give(sessionId, item, act, words)),
        }),
      ),
      always
        ? ui.button({
            key: `reply-${item.id}`,
            text: words.reply,
            size: "small",
            variant: "ghost",
            onPress: answer,
          })
        : ui.iconButton({
            key: `reply-${item.id}`,
            icon: "comment",
            size: "small",
            label: words.reply,
            help: words.reply,
            onPress: answer,
          }),
    ];
    return ui.row(
      { gap: 4, my: -4, shrink: false, align: "center", ...(always ? {} : { revealOnHover: true }) },
      buttons,
    );
  };

  const WORDS_OF = { size: 13, lineHeight: 16, wrap: true, selectable: true };
  const itemRow = (view, item, data, sessionId) => {
    const mark = given[keyOf(sessionId, item.id)];
    const over = item.struck === true || mark?.main === true;
    const link = linkOf(item, data);
    const plainInk = item.sign === "none" ? "text-muted" : "text-chrome";
    const struck = (more) =>
      ui.rich([{ text: breakable(item.text), strike: true }], { ...WORDS_OF, color: "text-faint", ...more });
    return ui.row(
      {
        key: `item-${item.id}`,
        role: "listitem",
        w: "full",
        gap: 10,
        px: 8,
        py: 7,
        radius: 6,
        hover: "surface-hover",
        hoverGroup: true,
      },
      [
        signOf(item, mark?.main ? mark.part : undefined),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [
          over
            ? struck({ key: "over", ...(mark && !still() ? { enter: "fade spring:0.28" } : {}) })
            : ui.text(breakable(item.text), { ...WORDS_OF, key: "text", color: plainInk }),
          item.note
            ? ui.text(breakable(item.note), { ...WORDS_OF, color: over ? "text-faint" : "text-muted" })
            : null,
        ]),
        actsOf(view, item, data, sessionId, mark),
        item.meta
          ? ui.text(item.meta, {
              size: 13,
              lineHeight: 16,
              color: "text-muted",
              tabular: true,
              truncate: true,
              shrink: true,
              maxW: WIDEST,
            })
          : null,
        link ? linkNode(view, link) : null,
      ],
    );
  };

  /** Off the screen: tells how wide or how high the room is that it lies in. */
  const ruler = (view, key, axis, onFound) =>
    ui.row(
      {
        key,
        opacity: 0,
        ...(axis === "x"
          ? { pin: { left: 0, right: 0, bottom: 0 }, h: 1, scrollX: true }
          : { pin: { top: 0, bottom: 0, left: 0 }, w: 1, scrollY: true }),
        onScroll: view.Handler(({ maxX, maxY }) => onFound(RULER - (axis === "x" ? maxX : maxY))),
      },
      [ui.box({ w: axis === "x" ? RULER : 1, h: axis === "x" ? 1 : RULER, shrink: false })],
    );

  const content = (view, data, sessionId, tab) => {
    const key = `${data.id}-${tab.id}`;
    const cut = tab.first > 0 && isText(tab.more) && whole[key] !== true;
    const items = cut ? tab.items.slice(0, tab.first) : tab.items;
    return ui.box(
      {
        key: `view-${tab.id}`,
        w: "full",
        // Left out, the app takes a fade of its own, with reduced motion too.
        ...(still()
          ? { enter: "none", exit: "none" }
          : {
              enter: `fade ${way > 0 ? "slide-left" : "slide-right"} spring:0.14`,
              exit: "fade spring:0.07",
            }),
      },
      [
        ui.col(
          {
            key: "scroll",
            w: "full",
            maxH: Math.max(BAR, Math.min(TALL, Math.round(windowHeight * SHARE) - BAR)),
            scrollY: true,
            focusable: true,
            px: SIDE,
            pt: SIDE,
            pb: 4,
          },
          [
            items.length === 0
              ? ui.text(tab.none, { size: 13, lineHeight: 16, color: "text-muted", px: 10, py: 8 })
              : ui.frame(
                  // One stop of the Tab key; the arrows go from one button to the next.
                  { role: "list", label: tab.name, w: "full", focusGroup: true },
                  items.map((item) => itemRow(view, item, data, sessionId)),
                ),
            cut
              ? ui.row({ pl: 26, pt: 2, pb: 4 }, [
                  ui.button({
                    key: "more",
                    text: tab.more,
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => {
                      whole[key] = true;
                      move(height());
                      changed.Fire();
                    }),
                  }),
                ])
              : null,
          ],
        ),
      ],
    );
  };

  /** No name of a tab, state or link takes more. */
  const LABEL = { size: 13, lineHeight: 16, truncate: true, maxW: WIDEST };
  /**
   * The tabs, with a light that goes to the one that is shown. The app draws what
   * moves so over all that came before it: so the light lies in a row of its
   * own, as wide by the same words, unseen, and the tabs come after it, raised.
   */
  const tabBar = (view, data, sessionId, lit) => {
    const glides = !still() && !narrow() && !(small.Get() && calm());
    // Raised and cut parts are drawn apart, which a text that goes by pays with each frame.
    const raised = glides && !(small.Get() && (line.run || line.gone > 0));
    const place = { shrink: false, h: TAB, px: narrow() ? 4 : 10, gap: 6, align: "center" };
    const name = (text, own) =>
      ui.text(text, {
        ...LABEL,
        weight: "medium",
        color: own ? "text-chrome" : "text-muted",
        hoverGroupColor: "text-chrome",
      });
    const COUNT = { ...LABEL, color: "text-muted", tabular: true };
    const under = data.tabs.map(({ id, name: text, count }) =>
      ui.row({ ...place, key: `under-${id}`, role: "none" }, [
        id === lit
          ? ui.box({
              key: "light",
              pin: { left: 0, right: 0, top: 0, bottom: 0 },
              radius: 6,
              fill: isDark() ? "surface-2" : "surface-1",
              ...(isDark() ? {} : { border: "border-weak" }),
              ...(glides
                ? { matched: "workit-light", enter: `spring:${LIGHT}`, exit: `spring:${LIGHT}` }
                : {}),
            })
          : null,
        ui.row({ gap: 6, opacity: 0 }, [name(text, false), count ? ui.text(count, COUNT) : null]),
      ]),
    );
    const tabs = data.tabs.map(({ id, name: text, count }) =>
      ui.row(
        {
          ...place,
          key: `tab-${id}`,
          role: "tab",
          label: count ? `${text} ${count}` : text,
          focusable: true,
          radius: 6,
          hoverGroup: true,
          onPress: view.Handler(() => pick(sessionId, id)),
        },
        [
          name(text, id === lit),
          count
            ? ui.text(count, {
                ...COUNT,
                key: `count-${count}`,
                ...(still() ? {} : { enter: "fade slide-up spring:0.2" }),
              })
            : null,
        ],
      ),
    );
    return ui.box(
      { key: "tabs", h: TAB, shrink: true, minW: 0, ...(narrow() ? { scrollX: true } : {}) },
      [
        ui.row({ key: "under" }, under),
        ui.frame(
          { key: "over", direction: "row", focusGroup: true, raise: raised, pin: { left: 0, top: 0 } },
          tabs,
        ),
      ],
    );
  };

  /** A text that goes on beyond its room fades there; without the color it is cut. */
  const fade = (side, angle) => {
    try {
      const color = ctx.GetService("Theme").Resolve(ground()).slice(0, 7);
      return ui.box({
        key: side,
        w: FADE,
        h: TAB,
        pin: { [side]: 0, top: 0 },
        gradient: [ui.hex(color), ui.hex(`${color}00`)],
        angle,
      });
    } catch {
      return null;
    }
  };
  /** The text in the small bar: it stands, goes by, or stands where it was stopped. */
  const rollingText = ({ rows, at, over, gone, run, turn }) => {
    const STYLE = { size: 13, lineHeight: 16, color: "text-muted", noWrap: true };
    if (calm()) return ui.text(rows[at].text, { ...STYLE, key: "cut", w: "full", fadeOut: true });
    const text = ui.text(rows[at].text, { ...STYLE, key: "text" });
    if (gone === 0 && !run) return text;
    const slide = run && { loop: `slide:${run.seconds / CUT}:${(gone - over) / MOVER}:0` };
    return ui.row({ key: "gone", w: MOVER, shrink: false, offset: { x: -gone, y: 0 } }, [
      ui.row({ key: `run${turn}:${gone}`, w: MOVER, shrink: false, ...slide }, [text]),
    ]);
  };
  const rolling = (view, data, sessionId) => {
    const { rows, at, turn, over, gone, run } = line;
    const glides = !tight() && !calm();
    return ui.row(
      {
        key: "roll",
        role: "button",
        label: rows[at].text,
        help: data.words.open,
        grow: 1,
        shrink: true,
        w: 0,
        minW: 0,
        h: TAB,
        ml: 10,
        clip: true,
        exit: "none",
        onPress: view.Handler(() => pick(sessionId, rows[at].tab)),
      },
      [
        ui.row(
          {
            key: `text${turn}`,
            w: "full",
            h: TAB,
            align: "center",
            enter: still() || calm() ? "none" : "fade slide-up spring:0.2",
            exit: "none",
            ...(calm()
              ? {}
              : { scrollX: true, onScroll: view.Handler(({ maxX }) => measured(turn, maxX)) }),
          },
          [tight() ? null : rollingText(line)],
        ),
        ruler(view, "room", "x", (found) => {
          if (found === room) return;
          room = found;
          plan();
          changed.Fire();
        }),
        glides && (run || gone > 0) ? fade("left", 90) : null,
        glides && (run || gone < over) ? fade("right", 270) : null,
      ],
    );
  };

  /** The app has no icon for these two. */
  const PAUSE = [
    { kind: "rect", rect: [5.4, 5, 1.6, 6] },
    { kind: "rect", rect: [9, 5, 1.6, 6] },
  ];
  const RESUME = [{ kind: "polygon", points: [[6, 4.5], [11.5, 8], [6, 11.5]] }];
  const pauseButton = (view, words) => {
    const name = halts.person ? words.resume : words.pause;
    return ui.row(
      {
        key: "pause",
        role: "button",
        label: name,
        help: name,
        focusable: true,
        center: true,
        shrink: false,
        w: TAB,
        h: TAB,
        radius: 6,
        hover: "surface-hover",
        press: "surface-press",
        onPress: view.Handler(() => {
          line = { ...line, rounds: 0 };
          halt("person", !halts.person);
        }),
      },
      [
        ui.canvas({
          w: 16,
          h: 16,
          viewBox: [16, 16],
          shapes: (halts.person ? RESUME : PAUSE).map((shape) => ({ ...shape, fill: "icon-weak" })),
        }),
      ],
    );
  };

  const bar = (view, data, sessionId, lit) => {
    const isSmall = small.Get();
    const { words } = data;
    // The arrow turns while the panel moves.
    const turned = moving?.turns ? moving.part : 1;
    const toggles = isSmall ? words.open : words.small;
    return ui.row({ key: "bar", w: "full", h: BAR, px: SIDE, align: "center" }, [
      tabBar(view, data, sessionId, lit),
      rolls() ? rolling(view, data, sessionId) : ui.spacer({ key: "gap" }),
      isSmall || narrow()
        ? null
        : ui.text(data.away, {
            key: "away",
            size: 13,
            lineHeight: 16,
            mx: 6,
            shrink: true,
            minW: 0,
            truncate: true,
            color: "text-muted",
            help: data.title,
          }),
      rolls() && !tight() ? pauseButton(view, words) : null,
      ui.iconButton({
        key: "size",
        icon: "chevron-down",
        label: toggles,
        help: toggles,
        shrink: false,
        onPress: view.Handler(() => {
          if (!small.Get()) return fold();
          unfold(sessionId, rolls() ? line.rows[line.at].tab : undefined);
          look(sessionId);
        }),
        rotate: 180 * (isSmall ? turned : 1 - turned),
      }),
    ]);
  };

  const panel = (view, data, sessionId) => {
    const isSmall = small.Get();
    const tab = tabOf(data, sessionId);
    const lit = rolls() ? line.rows[line.at].tab : tab.id;
    const cuts = isSmall && !moving ? {} : { clip: RADIUS };
    return ui.frame(
      {
        key: "panel",
        role: "region",
        label: data.title,
        w: "full",
        fill: ground(),
        radius: RADIUS,
        shadow: "raised",
        onHover: view.Handler(({ entered }) => halt("pointer", entered === true)),
        // Small, the key goes on to the app.
        ...(isSmall ? {} : { keys: ["Escape"], onKey: view.Handler(fold) }),
      },
      [
        // Its foot stays where it is: what is cut while it moves is the top.
        ui.box({ key: "frame", w: "full", ...cuts, ...(moving ? { h: moving.height } : {}) }, [
          ui.col({ key: "in", ...(moving ? { pin: { left: 0, right: 0, bottom: 0 } } : { w: "full" }) }, [
            // What goes when another tab comes may be higher: not over the bar.
            ui.box({ key: "views", w: "full", ...(cuts.clip ? { clip: true } : {}) }, [
              isSmall && !moving?.folds ? null : content(view, data, sessionId, tab),
            ]),
            bar(view, data, sessionId, lit),
            // As high as both: the app tells nothing of a box of which it draws no part,
            // nor a second time of one that is as high as before, so each has its own key.
            isSmall ? null : ruler(view, `tall-${moves}`, "y", tall),
          ]),
        ]),
      ],
    );
  };

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, { sessionId }) => {
      const found = open.Get()[sessionId];
      const data = found && { ...found, tabs: openTabs(found, sessionId) };
      if (sessionId !== shownNow) {
        shownNow = sessionId;
        if (sessionId && !data) task.defer(() => void seek(sessionId));
      }
      // Nothing to show yet: no bar, but for the person who asked.
      const shows = data !== undefined && (data.asked === true || !isEmpty(data));
      if (shows && small.Get()) roll(data, sessionId);
      // A panel that goes from under the pointer does not say that it left.
      else if (!shows) halts.pointer = false;
      const version = [sessionId, themeKey(), open, small, changed]
        .map((each) => each?.Version?.() ?? each)
        .concat(Composer.Quotable())
        .join(":");
      return view.Memo("catch-up", version, () => (shows ? panel(view, data, sessionId) : null));
    },
  });
});
