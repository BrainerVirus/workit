// The catch-up as a panel right above the message box of OpenCode Desktop
// (docs/specs/catch-up-panel.md): tabs at its foot, their content above them, or
// small, the same bar alone, with one text after the other beside the tabs. It
// draws what the message brings and holds no words and no rules of Workit: the
// app asks the person again after each change here, which is also why no
// formatter touches this file.
const plugin = require("@opencode/plugin");
const kit = require("@opencode/ui");

// What has a key gets a fade of the app's own when it comes, with reduced motion too,
// so a new tab was unreadable at first: here nothing moves unless it says so.
const atOnce = (make) => (props, children) => make({ enter: "none", exit: "none", ...props }, children);
const ui = {
  ...kit,
  ...Object.fromEntries(["box", "row", "col", "frame", "canvas", "image", "button", "iconButton"].map((name) => [name, atOnce(kit[name])])),
  text: (text, props) => kit.text(text, { enter: "none", exit: "none", ...props }),
  rich: (parts, props) => kit.rich(parts, { enter: "none", exit: "none", ...props }),
};

/** The data this file can draw; for another version the app's own line stays the only notice. */
const VERSION = 2;

// Times are in seconds, lengths in points.
const BAR = 40;
const TAB = 28;
const SIDE = 6;
const RADIUS = 10;
/** The content's height at most, and its share of the window's; what is longer scrolls. */
const TALL = 344;
const SHARE = 0.4;
/** A window less wide than this has closer tabs and nothing beside them. */
const NARROW = 560;
/**
 * One grid for all rows of a tab: the text begins behind the sign and ends this far from what its own
 * row has at the right (narrow: `CLOSE`); that is lined up from the right edge, so what one row
 * has not takes no room from its text.
 */
const SIGN = 26;
const CLEAR = 18;
const CLOSE = 8;
/** The raised button is at least so wide. */
const MAIN = 76;
/** The line of all texts of a row, and so many of them are shown before "Show more". */
const LINE = 18;
const LINES = { text: 3, advice: 2, note: 2 };
/** The time from the button and one button from the next, and what belongs together. */
const APART = 16;
const NEAR = 8;
/** So far an arrow's line is from the edge of its picture. */
const INSET = 4;
/** So far around its word a link can be pressed. */
const REACH = 8;
/** The least contrast of small text that is quiet; what the pointer lights takes a little of it. */
const CONTRAST = 4.8;
/** Everything that moves goes so many times slower: only to look at it. */
const SLOWER = 1;
/** A frame that came late moves nothing further than this. */
const LONGEST_STEP = 0.05;
/** So long a sign, a line and the buttons of a row take into their new state. */
const TURN = 0.9;
/** So long the app takes to show the name in a button that is new. */
const NAMED = 0.15;
/** What is new stays lit so long, and then fades. */
const LIT = 0.75;
/** How far the content comes from the side, and how much later each row than the one before it. */
const SLIDE = 18;
const STAGGER = 0.014;
/** The text in the small bar: how far it comes from below, and from the side. */
const UP = 14;
const ASIDE = 30;
/** Without a word of the app on the height it stands at once. */
const NO_WORD = 0.3;
/** Opened after this, it asks for the newest. */
const OLD = 30;
/** What came just now is not asked for again. */
const FRESH = 2;

/** A server part that does not answer at the start is asked so many times, so far apart. */
const TRIES = 4;
const AGAIN = 5;
/** A message box that is empty for a moment only, while a session comes, says nothing about its cards. */
const SETTLES = 0.5;
/** So long a mark counts of which no window is known that has its card, in milliseconds. */
const KEPT = 24 * 60 * 60 * 1000;
/** What is typed into the field is given to the app's store after such a pause; the app writes it to the disk later. */
const PAUSE_SAVES = 0.5;
/** The field has the keyboard after so many looks, this far apart: the first time the app gives it late or not at all. */
const LOOKS = 40;
const LOOK = 0.05;
/** So many of the newest messages are read to see what became of a sent answer. */
const PAGE = 50;
/** A message that was sent is in the queue or the conversation after this. */
const ON_ITS_WAY = 60;
/** A field that loses the keyboard so soon after new data lost it by them. */
const JUST = 1;
/** So many sent messages are known with their cards, for an undo. */
const SENT = 20;
/** How long a text stands at least, and the letters a person reads in a second. */
const LEAST = 4;
/** No text in the small bar needs more letters. */
const LONG_ENOUGH = 200;
const LETTERS = 15;
/** A text longer than its room: how fast it goes by, and how long its start and its end stand. */
const SPEED = 80;
const REST = 1.3;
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
/** Less of a list than this under its lower edge is no more of it. */
const HARDLY = 4;
const QUOTE_WIDTH = 320;
const WIDEST = 160;

const isText = (value) => typeof value === "string" && value !== "";
const isMaybeText = (value) => value === undefined || typeof value === "string";
const isMaybeList = (value, isOne) =>
  value === undefined || (Array.isArray(value) && value.every(isOne));
const isAct = (act) => isText(act?.label) && isText(act.say) && isMaybeText(act.card);
const isWrite = (write) => [write?.label, write?.how, write?.item].every(isText);
const isItem = (item) =>
  isText(item?.id) &&
  isText(item.text) &&
  [item.sign, item.advice, item.note, item.meta, item.quote, item.chat].every(isMaybeText) &&
  isMaybeList(item.acts, isAct) &&
  isMaybeList(item.does, isWrite) &&
  isMaybeList(item.inside, (each) => each?.inside === undefined && isItem(each));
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
  "held",
  "elsewhere",
  "copy",
  "comment",
  "attach",
  "mine",
  "yours",
  "edit",
  "quoted",
  "refused",
  "waiting",
  "from",
  "more",
  "less",
  "chat",
  "unsaved",
];

/** The catch-up in the data, or null: damaged or unknown data show nothing. */
const readPanel = (metadata) => {
  const data = metadata?.workitCatchUp;
  const known =
    data?.version === VERSION &&
    isText(data.title) &&
    typeof data.away === "string" &&
    WORDS.every((word) => isText(data.words?.[word])) &&
    Array.isArray(data.tabs) &&
    data.tabs.length > 0 &&
    data.tabs.every(isTab);
  return known ? data : null;
};

/**
 * How something moves: `seconds` in all, and `at`: how much of the way it has
 * made then. A spring with a `damping` of 1 or more never goes beyond its end.
 */
const spring = (response, damping) => {
  const speed = (2 * Math.PI) / response;
  const swing = speed * Math.sqrt(Math.max(0, 1 - damping ** 2));
  const at = (time) =>
    damping >= 1
      ? 1 - Math.exp(-speed * time) * (1 + speed * time)
      : 1 - Math.exp(-damping * speed * time) *
          (Math.cos(swing * time) + ((damping * speed) / swing) * Math.sin(swing * time));
  let seconds = 3;
  while (seconds > 0.05 && Math.abs(1 - at(seconds)) < 0.002) seconds -= 0.01;
  return { seconds, at };
};
const SMOOTH = spring(0.42, 1);
const SNAPPY = spring(0.34, 0.86);
/** A text that opens or closes: about 0.3 s. */
const OPENS = spring(0.22, 1);
const ROLL = spring(0.55, 0.78);
/** The front edge of the light, and the one that follows. */
const LEAD = spring(0.26, 0.92);
const TRAIL = spring(0.44, 0.94);
const even = (seconds) => ({ seconds, at: (time) => time / seconds });
const portion = (time, seconds) => Math.min(1, Math.max(0, time / seconds));
const soft = (value) => value * value * (3 - 2 * value);
const sprung = (how, time) => (time <= 0 ? 0 : time >= how.seconds ? 1 : how.at(time));

// What the app's stores hold outlives this file: an update of the plugin reads what the
// one before it wrote, in a window that stays open too. So all of it is looked at like
// the data of the server part, and has the number of its form. 4.2.0 wrote none.
/** Raise it with each change of what is stored that an older or a newer file would read wrongly. */
const FORM = 1;
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const entriesOf = (value) => (isRecord(value) ? Object.entries(value) : []);
const textsOf = (value) => (Array.isArray(value) ? value.filter(isText) : []);
const readOpen = (value) =>
  Object.fromEntries(entriesOf(value).filter(([, data]) => isText(data?.id) && readPanel({ workitCatchUp: data }) !== null));
const readMarks = (value) =>
  Object.fromEntries(entriesOf(value).flatMap(([id, mark]) => {
    if (!isItem(mark?.item) || !isText(mark.tab) || !isMaybeText(mark.say) || !isMaybeText(mark.message)) return [];
    // The print of its card came after 4.2.0; that of Agree can be told from the item.
    const agree = mark.main === true && mark.item.acts?.find(({ main }) => main);
    const card = Number.isFinite(mark.card) ? mark.card : agree ? printOf(`${mark.item.text}\n${agree.say}`) : undefined;
    return [[id, { ...mark, card, by: textsOf(mark.by), at: Number.isFinite(mark.at) ? mark.at : 0 }]];
  }));
const readBatches = (value) =>
  (Array.isArray(value) ? value : []).flatMap((batch) =>
    isRecord(batch?.marks) && isMaybeText(batch.message)
      ? [{ ...batch, marks: readMarks(batch.marks), known: textsOf(batch.known) }]
      : []);
/** The person's own words: kept in whatever form they are, as long as they can be read. */
const readDrafts = (value) =>
  Object.fromEntries(entriesOf(value).flatMap(([id, draft]) => {
    const text = isText(draft) ? draft : draft?.text;
    if (!isText(text)) return [];
    return [[id, isItem(draft.item) ? { item: draft.item, tab: draft.tab, text } : { text }]];
  }));
/** A store whose value is read by `read`, which gives what is empty for what it cannot read; `any`: also from another form. */
const formed = (store, read, any = false) => {
  // The same object was read already.
  const known = new WeakMap();
  const readAll = (raw) => {
    const isOurs = isRecord(raw) && "form" in raw;
    return read(isOurs && raw.form !== FORM && !any ? undefined : isOurs ? raw.value : raw);
  };
  return {
    Get: (...of) => {
      const raw = store.Get(...of);
      if (typeof raw !== "object" || raw === null) return readAll(raw);
      if (!known.has(raw)) known.set(raw, readAll(raw));
      return known.get(raw);
    },
    Set: (...args) => store.Set(...args.slice(0, -1), { form: FORM, value: args.at(-1) }),
    Version: () => store.Version(),
    Changed: store.Changed,
  };
};

/** The person's words in the text of a reply's card, by their print: the quote before them may have any form. */
const wordsIn = (card, said) => {
  for (let at = card.indexOf("\n\n"); at >= 0; at = card.indexOf("\n\n", at + 1)) {
    const from = card.indexOf(": ", at);
    if (from >= 0 && printOf(card.slice(from + 2)) === said) return card.slice(from + 2);
  }
  return undefined;
};

/** A link to a page of a host that the data allow, or null: nothing else is ever opened. */
const HOST = /^https?:\/\/[^\s\\@/]+\/$/iu;
const linkOf = ({ link }, { hosts }) =>
  isText(link?.label) &&
  isText(link.url) &&
  Array.isArray(hosts) &&
  hosts.some((host) => isText(host) && HOST.test(host) && link.url.startsWith(host)) &&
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

/**
 * The app moves words to the next line so that a short last line gets longer, and leaves room free
 * above it. With a line of spaces after them the last line is never short, so each line takes what
 * fits; spaces at the end begin no line.
 */
const TAIL = " ".repeat(160);

/** It waits for an answer of the person: with a button that gives one, or a quote for a reply alone. */
const isAsk = ({ acts = [], quote }) =>
  acts.some(({ main }) => main) || (acts.length === 0 && quote !== undefined);
/** Among the rows of a tab, and those that one of them shows under it. */
const hasItem = (items, id) => items.some((item) => item.id === id || (item.inside ?? []).some((each) => each.id === id));
/** A card's text as a number of 53 bits: enough to know it again, and its words are kept nowhere. */
const printOf = (text) => {
  let [one, two] = [0xdeadbeef, 0x41c6ce57];
  for (let at = 0; at < text.length; at += 1) {
    one = Math.imul(one ^ text.charCodeAt(at), 2654435761);
    two = Math.imul(two ^ text.charCodeAt(at), 1597334677);
  }
  one = Math.imul(one ^ (one >>> 16), 2246822507) ^ Math.imul(two ^ (two >>> 13), 3266489909);
  two = Math.imul(two ^ (two >>> 16), 2246822507) ^ Math.imul(one ^ (one >>> 13), 3266489909);
  return 4294967296 * (2097151 & two) + (one >>> 0);
};
const isEmpty = ({ tabs }) => tabs.every(({ items, closed = [] }) => items.length + closed.length === 0);
const rowsOf = ({ tabs }) =>
  tabs.flatMap(({ id, roll }) => roll.map(({ text, item }) => ({ tab: id, text, item })));

// The only words here: the app lists the command before any data came.
const COMMAND = {
  en: { title: "Workit: show the catch-up", failed: "Workit cannot tell now what is open.", broken: "Restart the app to see the panel" },
  es: { title: "Workit: mostrar el resumen", failed: "Workit no puede decir ahora qué está abierto.", broken: "Reinicia la app para ver el panel" },
  pt: { title: "Workit: mostrar o resumo", failed: "O Workit não consegue dizer agora o que está aberto.", broken: "Reinicie o app para ver o painel" },
};

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Composer = ctx.GetService("Composer");
  const Store = ctx.GetService("Store");
  const App = ctx.GetService("App");
  // In memory and shared by the app's windows.
  const open = formed(Store.Memory("open", {}), readOpen);
  const seen = formed(Store.Memory("seen", []), textsOf);
  /** Saved with the app: small or not, it stays as the person left it. Yes or no has no form. */
  const stored = Store.Value("small", false);
  const small = { Get: () => stored.Get() === true, Set: (value) => stored.Set(value), Version: () => stored.Version() };
  /** What of a session's panel is in its message, by item: also after another session, or a restart. */
  const marks = formed(Store.SessionValue("given", {}), readMarks);
  /** The cards of the last messages of a session, for the one that an undo puts back into the message box. */
  const batches = formed(Store.SessionValue("sent", []), readBatches);
  /** Words that were typed into a field that closed before they were in the message, by item. */
  const drafts = formed(Store.SessionValue("drafts", {}), readDrafts, true);
  const changed = ctx.CreateSignal();
  // A session's value tells the other windows nothing, one in memory does, though a
  // window in the background may draw later: `give` looks at the marks again.
  const marked = formed(Store.Memory("marked", 0), (value) => (Number.isFinite(value) ? value : 0));
  marked.Changed.Connect(() => changed.Fire());
  const setMarks = (sessionId, own) => {
    marks.Set(sessionId, own);
    marked.Set(marked.Get() + 1);
  };
  // Each window has a message box of its own for a session, so a mark names the
  // windows (`by`) whose box has its card, or may have it. Those that are open:
  const me = ctx.GetService("System").RandomId();
  const windows = formed(Store.Memory("windows", []), textsOf);
  /** The newest change of a session that a window asked for: the others do not ask again. */
  const told = formed(Store.Memory("told", {}), (value) => (isRecord(value) ? value : {}));
  windows.Set([...windows.Get(), me]);
  const still = () => App.ReducedMotion();
  let windowHeight = 800;
  let windowWidth = 1280;

  const put = (sessionId, data) => open.Set({ ...open.Get(), [sessionId]: data });

  Server.OnEvent("session.inbox.").Connect((event) => {
    const { sessionID, inboxID: id, item } = event.data ?? {};
    if (isText(sessionID) && isText(id)) follow(event.type, sessionID, id, item);
    if (event.type !== "session.inbox.enqueued") return;
    // Not a prompt's: whoever writes one could make it look like Workit's.
    const data = item?.type === "synthetic" ? readPanel(item.payload?.metadata) : null;
    if (!data || !isText(sessionID) || !isText(id) || seen.Get().includes(id)) return;
    seen.Set([...seen.Get(), id]);
    put(sessionID, { ...data, id });
    asked[sessionID] = Date.now();
  });

  // The server part says what is open now: all of it for the command, and the
  // newest of the panel that is there when the person looks, or when the server
  // part tells that a turn ended or an open item changed. Not when the app says that a
  // session is no longer at work (`busy`): one whose subagents run always is.
  const Sessions = ctx.GetService("Sessions");
  /** When this window last had an answer for a session. */
  const asked = {};
  const ask = async (sessionID, left) => {
    const directory = Sessions.Get(sessionID)?.directory;
    const answer = await Server.RpcAsync("workit", "catchUp", { sessionID, left }, { directory });
    return answer.ok ? readPanel(answer.json?.output ?? answer.json) : null;
  };
  const isSame = (one, other) => JSON.stringify(one) === JSON.stringify(other);
  const renew = async (sessionId) => {
    const before = open.Get()[sessionId]?.id;
    if (!before) return;
    const next = await ask(sessionId, true);
    const last = open.Get()[sessionId];
    // Another panel came meanwhile.
    if (!next || last?.id !== before) return next !== null;
    asked[sessionId] = Date.now();
    const newer = { ...last, ...next };
    // The same again draws nothing.
    if (!isSame(newer, last)) put(sessionId, newer);
    return true;
  };
  // After a start of the app nothing is in memory: a session gets what there is to
  // show each time it is opened, and when something changes in it, as long as it
  // has no bar. The server part may not be there yet.
  let shownNow;
  let retry = null;
  const seek = async (sessionId, left = TRIES) => {
    const data = await ask(sessionId, true).catch(() => null);
    if (open.Get()[sessionId]) return;
    if (data && !isEmpty({ tabs: openTabs(data, sessionId) })) {
      const now = Date.now();
      asked[sessionId] = now;
      put(sessionId, { ...data, id: `back-${now}` });
    } else if (!data && left > 1 && sessionId === shownNow) retry = task.delay(AGAIN, () => void seek(sessionId, left - 1));
  };
  const refresh = (sessionId) =>
    (open.Get()[sessionId] ? renew(sessionId) : seek(sessionId, 1)).catch(() => undefined);
  /** What changed while nobody could see it: asked for when the window is seen again. */
  let missed = false;
  Server.OnEvent("rpc.workit.changed").Connect(async ({ data }) => {
    const { at, sessionIDs, ended } = data ?? {};
    // Another session is asked for when it is opened.
    if (Array.isArray(sessionIDs) && sessionIDs.includes(shownNow) && Composer.Active()) {
      const sessionId = shownNow;
      if (halts.hidden) missed = true;
      else if (told.Get()[sessionId] !== at) {
        told.Set({ ...told.Get(), [sessionId]: at });
        await refresh(sessionId);
      }
    }
    // After the newest came: what is still open stands there with its newest words.
    if (Array.isArray(ended)) for (const each of ended) if (isText(each)) await endSent(each);
  });
  // What changed while the server was away was told to nobody. Its part may come a little later.
  const recover = async (left = TRIES) => {
    const sessionId = shownNow;
    if (!sessionId) return;
    if (halts.hidden) missed = true;
    else if (!open.Get()[sessionId]) void seek(sessionId);
    else if (await renew(sessionId).catch(() => false)) await endSent(sessionId);
    else if (left > 1 && sessionId === shownNow) {
      if (retry) task.cancel(retry);
      retry = task.delay(AGAIN, () => void recover(left - 1));
    }
  };
  Server.Connected.Connect((isUp) => {
    if (isUp) void recover();
  });
  /** A session comes on the screen, also from another page: what is new there shows at once. */
  const visit = (sessionId) => {
    if (sessionId === shownNow) return;
    letClosedGo();
    closeField();
    shownNow = sessionId;
    if (retry) task.cancel(retry);
    retry = null;
    for (const card of Object.values(cards)) card.sure = false;
    if (!sessionId) return;
    if (!open.Get()[sessionId]) void seek(sessionId);
    else if (Date.now() - (asked[sessionId] ?? 0) > FRESH * 1000) void renew(sessionId);
    // A turn may have ended while no window was there.
    void endSent(sessionId);
    if (Object.keys(cards).length > 0) task.delay(SETTLES, tidy);
  };
  App.RouteChanged.Connect((route) => visit(route?.kind === "session" ? route.sessionId : undefined));
  const look = (sessionId) => {
    if (Date.now() - (asked[sessionId] ?? 0) > OLD * 1000) void renew(sessionId);
  };

  // The app's own card of a mark, as long as the session stays on the screen: after
  // another page the app gives its cards new ids and tells them nobody.
  const cards = {};
  const keyOf = (sessionId, item) => `${sessionId}\n${item}`;
  const marksOf = (sessionId) => (sessionId ? (marks.Get(sessionId) ?? {}) : {});
  /** Words of a reply that did not reach the agent wait in its field, after those that are there. */
  const keepSaid = (sessionId, id, { item, tab, say }) => {
    const text = draftsOf(sessionId)[id]?.text;
    if (text !== say) setDraft(sessionId, id, { item, tab, text: text ? `${text}\n${say}` : say });
  };
  const unmark = (sessionId, items) => {
    // Of a card that nobody saw the words are kept: it may never have been there.
    for (const id of items) {
      const mark = marksOf(sessionId)[id];
      if (mark?.back && mark.say && !mark.read && !mark.message) keepSaid(sessionId, id, mark);
    }
    const left = Object.entries(marksOf(sessionId)).filter(([item]) => !items.includes(item));
    for (const item of items) delete cards[keyOf(sessionId, item)];
    // Another answer to it still waits in the queue: then the question has that one.
    const others = items.flatMap((item) => {
      const batch = queued(sessionId, item);
      return batch ? [[item, { ...batch.marks[item], by: [], sent: true, read: false, message: batch.message }]] : [];
    });
    setMarks(sessionId, Object.fromEntries([...left, ...others]));
    changed.Fire();
  };
  /** The message in the queue that has an answer to the item, as far as its events told. */
  const queued = (sessionId, item) =>
    (batches.Get(sessionId) ?? []).findLast((each) => each.message && !each.read && each.marks[item]);
  // What a mark is of: `main`, the answer that a button gives; `kind: "reply"`, the
  // person's own words, in `say`. After its message was sent (`sent`), which may wait in the
  // queue, the mark goes on until the turn that read it (`read`) is over: till then the
  // question has its answer, whatever a refresh says.
  const isReply = (mark) => mark?.kind === "reply";
  const readServer = async (sessionId, what) => {
    const { directory } = Sessions.Get(sessionId) ?? {};
    const answer = await Server.RequestAsync("GET", `/api/session/${sessionId}/${what}`, undefined, { directory }).catch(() => null);
    const list = answer?.ok ? answer.json?.data : null;
    return { list: Array.isArray(list) ? list : null, isGone: answer?.status === 404, isThere: answer?.ok === true };
  };
  /**
   * Ends the sent answers whose turn is over: the row is then what the newest data say.
   * Only the server knows, and is asked while there are any. A session that is not at
   * work says nothing: a queue that was stopped keeps its messages. What waits there stays
   * sent; what is in the conversation is over once the agent wrote after it and came to
   * rest; what is in neither was taken out. No answer: all stays as it is.
   */
  const endSent = async (sessionId) => {
    const sent = () => Object.entries(marksOf(sessionId)).filter(([, mark]) => mark.sent);
    const waiting = () => (batches.Get(sessionId) ?? []).filter((each) => each.message && !each.read);
    if (sent().length === 0 && waiting().length === 0) return;
    // In this order: a message goes from the queue into the conversation, never back.
    const { list: inbox } = await readServer(sessionId, "inbox");
    const { list: said } = inbox ? await readServer(sessionId, `message?order=desc&limit=${PAGE}`) : {};
    if (!said) return;
    const isKnown = ({ id }) => (batches.Get(sessionId) ?? []).some((each) => each.message === id);
    // Sent, or changed in the queue, while no window heard of it.
    for (const { id, type, payload } of inbox)
      if (!isKnown({ id })) follow("session.inbox.enqueued", sessionId, id, { type, payload });
    for (const { id, type, text, metadata } of said) {
      const cardsOf = Array.isArray(metadata?.comments) ? metadata.comments.map((each) => printOf(String(each?.comment))) : [];
      if (type !== "user" || isKnown({ id }) || !sent().some(([, mark]) => !mark.message && cardsOf.includes(mark.card))) continue;
      follow("session.inbox.enqueued", sessionId, id, { type, payload: { text, metadata } });
    }
    const messages = new Set([...sent().map(([, mark]) => mark.message), ...waiting().map((each) => each.message)]);
    messages.delete(undefined);
    for (const message of messages) {
      if (inbox.some(({ id }) => id === message)) continue;
      let at = said.findIndex(({ id }) => id === message);
      if (at < 0) {
        const { isGone, isThere } = await readServer(sessionId, `message/${message}`);
        if (isGone) leaveQueue(sessionId, message);
        if (!isThere) continue;
        // Older than the page.
        at = said.length;
      }
      follow("session.inbox.delivered", sessionId, message);
      const rest = said.findIndex(({ type }) => type === "idle");
      const wrote = said.findIndex(({ type }) => type === "assistant");
      if (rest < 0 || rest > at || wrote < 0 || wrote > at) continue;
      const over = sent().flatMap(([item, mark]) => (mark.message === message ? [item] : []));
      if (over.length > 0) unmark(sessionId, over);
    }
    // Its sending failed: no message has it. A moment is left for one that is on its way.
    const lost = sent().filter(([, mark]) => !mark.message && Date.now() - (mark.sentAt ?? 0) > ON_ITS_WAY * 1000);
    if (lost.length === 0) return;
    unmark(sessionId, lost.map(([id]) => id));
    for (const [id, mark] of lost) if (mark.say) keepSaid(sessionId, id, mark);
  };
  /** Two messages with the same cards: one was changed in the queue and is the other now. */
  const hasSameCard = (one, other) => Object.entries(one.marks).some(([id, { card }]) => card !== undefined && other.marks[id]?.card === card);
  /** The marks of a message without the person's words; `said`: the print of them. */
  const bare = ({ marks: own }) =>
    Object.fromEntries(Object.entries(own).map(([id, { say, ...mark }]) => [id, say ? { ...mark, said: printOf(say) } : mark]));
  /**
   * A message was taken out of the queue. Its questions are open again, and the words of a
   * reply wait in its field, unless the message box turns out to have the cards again
   * (`lookFor`).
   */
  const leaveQueue = (sessionId, message) => {
    const own = marksOf(sessionId);
    const known = batches.Get(sessionId) ?? [];
    const batch = known.find((each) => each.message === message);
    const others = known.filter((each) => each !== batch);
    // Each window hears of it, and any may be the one whose box has it now.
    if (batch && !batch.read) batches.Set(sessionId, known.map((each) => (each === batch ? { ...each, marks: bare(each), read: true } : each)));
    for (const [id, { item: of, tab, say }] of Object.entries(batch?.marks ?? {})) {
      // One that was changed there goes on in the new message.
      const goesOn = others.some((each) => each.message && !each.read && hasSameCard(each, batch) && each.marks[id]?.say === say);
      if (say && !goesOn) keepSaid(sessionId, id, { item: of, tab, say });
    }
    const back = Object.keys(own).filter((id) => own[id].message === message);
    if (back.length > 0) unmark(sessionId, back);
    if (batch && !others.some((each) => each.message && !each.read && hasSameCard(each, batch))) void lookFor(sessionId, batch);
    if (sessionId === shownNow && open.Get()[sessionId]) void renew(sessionId);
  };
  /** The way of a sent message: into the queue, to the agent, or taken out again. */
  const follow = (type, sessionId, message, item) => {
    const own = marksOf(sessionId);
    if (type === "session.inbox.enqueued") {
      if (item?.type !== "user") return;
      if (sessionId === shownNow) letClosedGo();
      const { text, metadata } = item.payload ?? {};
      const sentCards = Array.isArray(metadata?.comments) ? metadata.comments.map((each) => String(each?.comment)) : [];
      const comments = sentCards.map(printOf);
      const has = (mark) => mark.card !== undefined && comments.includes(mark.card);
      // Whichever window sent it: what the message has is no more in a message box.
      const gone = Object.keys(own).filter((id) => !own[id].sent && has(own[id]));
      if (gone.length > 0) {
        keepBatch(sessionId, gone);
        endMarks(sessionId, gone, true);
      }
      const known = batches.Get(sessionId) ?? [];
      // One that was changed in the queue comes as a new message, before the old one is cancelled.
      const at = known.findLastIndex((each) => Object.values(each.marks).some(has));
      if (at >= 0 && !known.some((each) => each.message === message)) {
        const all = Object.entries(known[at].marks);
        // Sent again after an undo: the words were kept no more, but the message has them.
        const withWords = ([id, { said, ...mark }]) =>
          [id, { ...mark, say: mark.say ?? (said === undefined ? undefined : wordsIn(sentCards[comments.indexOf(mark.card)], said)) }];
        const typed = printOf((metadata?.displayText ?? text ?? "").trim());
        const batch = { message, typed, marks: Object.fromEntries(all.filter(([, mark]) => has(mark)).map(withWords)) };
        const others = known[at].message ? known : known.filter((_each, nth) => nth !== at);
        batches.Set(sessionId, [...others, batch].slice(-SENT));
        // It was not said: taken out by hand, or its card is in another window's box, of which nobody knew more.
        const { from, known: sure = [], message: before } = known[at];
        const unsaid = before ? [] : all.filter(([, mark]) => !has(mark));
        const rest = windows.Get().filter((each) => each !== from);
        const now = marksOf(sessionId);
        const elsewhere = unsaid.filter(([id]) => !sure.includes(id) && rest.length > 0 && (!now[id] || now[id].sent));
        const stale = unsaid.flatMap(([id]) => (now[id]?.sent && !elsewhere.some(([each]) => each === id) ? [id] : []));
        if (stale.length > 0) unmark(sessionId, stale);
        if (elsewhere.length > 0)
          setMarks(sessionId, {
            ...marksOf(sessionId),
            ...Object.fromEntries(elsewhere.map(([id, mark]) => [id, { ...mark, by: rest, back: true }])),
          });
        if (unsaid.length > 0 && open.Get()[sessionId]) void renew(sessionId);
        // What it holds has its answer, whatever became of the mark meanwhile.
        const said = Object.entries(batch.marks).map(([id, mark]) => [id, { ...mark, ...marksOf(sessionId)[id], say: mark.say, by: [], sent: true, read: false, message }]);
        setMarks(sessionId, { ...marksOf(sessionId), ...Object.fromEntries(said) });
        if (unsaid.length > 0 && open.Get()[sessionId]) void renew(sessionId);
      }
      // Sent without any of the cards that were only supposed: they were not there.
      const now = marksOf(sessionId);
      const supposed = Object.keys(now).filter((id) => now[id].back && now[id].sent && !now[id].message);
      if (at < 0 && supposed.length > 0) unmark(sessionId, supposed);
    } else if (type === "session.inbox.delivered") {
      // The agent has them: the words are in the message, and kept here no more.
      const known = batches.Get(sessionId) ?? [];
      if (known.some((each) => each.message === message && !each.read))
        batches.Set(sessionId, known.map((each) =>
          each.message === message ? { ...each, marks: bare(each), read: true } : each));
      if (Object.values(own).some((mark) => mark.message === message))
        setMarks(sessionId, Object.fromEntries(Object.entries(own).map(([id, mark]) => [id, mark.message === message ? { ...mark, read: true } : mark])));
    } else if (type === "session.inbox.cancelled") {
      leaveQueue(sessionId, message);
    }
  };
  /** The marks `items` were sent: a later undo needs to know what the message had. */
  const keepBatch = (sessionId, items) => {
    const own = marksOf(sessionId);
    // With the person's words until the agent has the message: the queue's undo does not bring them back.
    const batch = Object.fromEntries(items.map((item) => [item, own[item]]));
    /** Which of them this window knows by their ids: the others it may have, as after a start. */
    const known = items.filter((item) => cards[keyOf(sessionId, item)]);
    batches.Set(sessionId, [...(batches.Get(sessionId) ?? []), { marks: batch, from: me, known }].slice(-SENT));
  };
  /**
   * An undo of a message that the agent had puts it with its cards back into the message
   * box of one window, before the event of it: there the questions have their answer
   * again. The app gave the cards new ids and tells nobody, so they cannot be seen
   * here, and only the person can take them out.
   */
  const isBackIn = (sessionId, batch) =>
    Sessions.Routed()?.id === sessionId && Composer.Active() && !Composer.IsEmpty() && printOf(Composer.Text().trim()) === batch.typed;
  const bringBack = (sessionId, message) => {
    const batch = (batches.Get(sessionId) ?? []).find((each) => each.message === message);
    const claim = () => isBackIn(sessionId, batch) && claimBox(sessionId, batch);
    if (batch && !claim()) task.delay(SETTLES, claim);
  };
  /** This window's message box has the cards of that message. */
  const claimBox = (sessionId, batch, isReplaced = true) => {
    const own = { ...marksOf(sessionId) };
    for (const [item, { sent: _sent, message: _message, read: _read, ...mark }] of Object.entries(batch.marks)) {
      // Another window's message has an answer to it too: that one goes on when this box is emptied.
      const others = own[item] && !own[item].sent ? holders(own[item]).filter((each) => each !== me) : [];
      own[item] = others.length > 0 ? { ...own[item], by: [...others, me] } : { ...mark, by: [me], at: Date.now(), back: true };
      delete cards[keyOf(sessionId, item)];
    }
    setMarks(sessionId, own);
    changed.Fire();
    // What else was in the box gave way to that message.
    tidy();
    if (isReplaced) release(sessionId, mineIn(sessionId).filter((item) => !batch.marks[item] && !cards[keyOf(sessionId, item)]));
    return true;
  };
  /**
   * `/undo` takes a message out of the queue with its cards and replaces what is in the
   * box; the button in the queue adds only its text to that, and the event is the same.
   * The box is only read, never written: with more text before it, or a card that is
   * still there, it was the button. Else nobody can tell: the question stays closed,
   * with the person's words, until the box is empty or its message says what it has.
   */
  const lookFor = async (sessionId, batch) => {
    const isWhole = () => isBackIn(sessionId, batch);
    if (!isWhole()) await task.wait(SETTLES);
    if (!isWhole()) return;
    tidy();
    if (Composer.Text() !== "" && mineIn(sessionId).some((item) => cards[keyOf(sessionId, item)])) return;
    const words = Object.entries(batch.marks).map(([id, { said, say }]) => {
      const draft = draftsOf(sessionId)[id]?.text;
      return [id, draft !== undefined && printOf(draft) === (said ?? (say && printOf(say))) ? draft : undefined];
    });
    const own = marksOf(sessionId);
    // One that has another answer in the message keeps that.
    const free = words.filter(([id]) => !own[id] || own[id].sent);
    claimBox(sessionId, { marks: Object.fromEntries(free.map(([id, say]) => [id, { ...batch.marks[id], say }])) }, false);
    // Only now: the words are never nowhere.
    for (const [id, say] of free) if (say) setDraft(sessionId, id);
  };
  Server.OnEvent("session.revert.staged").Connect(({ data }) => {
    const [sessionId, message] = [data?.sessionID, data?.revert?.messageID];
    if (!isText(sessionId) || !isText(message)) return;
    // It is out of the queue in any case.
    const known = batches.Get(sessionId) ?? [];
    if (known.some((each) => each.message === message && !each.read))
      batches.Set(sessionId, known.map((each) => (each.message === message ? { ...each, read: true } : each)));
    // What the person takes back was never answered; what still waits in the queue is.
    const own = marksOf(sessionId);
    const back = Object.keys(own).filter((id) => own[id].sent && (own[id].read || own[id].message === message));
    if (back.length > 0) unmark(sessionId, back);
    bringBack(sessionId, message);
  });
  const isMine = ({ by }) => by.includes(me);
  const holders = ({ by }) => by.filter((each) => windows.Get().includes(each));
  /** This window has the cards of `items` no more. A mark ends with the last window that may have its card; `sent`: a reply goes on. */
  const release = (sessionId, items, sent = false) => {
    const own = { ...marksOf(sessionId) };
    const ended = items.filter((item) => own[item] && holders(own[item]).every((each) => each === me));
    const shared = items.filter((item) => own[item] && !ended.includes(item));
    for (const item of shared) own[item] = { ...own[item], by: own[item].by.filter((each) => each !== me) };
    if (shared.length > 0) setMarks(sessionId, own);
    endMarks(sessionId, ended, sent);
    return ended;
  };
  const endMarks = (sessionId, ended, sent) => {
    const own = { ...marksOf(sessionId) };
    const goOn = sent ? ended.filter((item) => own[item].main || isReply(own[item])) : [];
    for (const item of goOn) {
      own[item] = { ...own[item], by: [], sent: true, sentAt: Date.now() };
      delete cards[keyOf(sessionId, item)];
    }
    if (goOn.length > 0) setMarks(sessionId, own);
    if (ended.length > goOn.length) unmark(sessionId, ended.filter((item) => !goOn.includes(item)));
  };
  const mineIn = (sessionId) =>
    Object.entries(marksOf(sessionId)).flatMap(([item, mark]) => (isMine(mark) ? [item] : []));
  const visited = new Set();
  ctx.Disposing.Connect((reason) => {
    closeField();
    const others = windows.Get().filter((each) => each !== me);
    // A closed window's message box is gone for good; that of the last one, or of an
    // app that quits, comes back with the next start.
    if (reason === "window-close" && others.length > 0)
      for (const sessionId of visited) release(sessionId, mineIn(sessionId));
    windows.Set(others);
  });
  const isAgreed = (sessionId, item) => marksOf(sessionId)[item]?.main === true;
  /** The person has done their part: nothing to do there, whatever becomes of it. */
  const isAnswered = (sessionId, item) => {
    const mark = marksOf(sessionId)[item.id];
    return mark?.main === true || (isReply(mark) && isAsk(item));
  };
  /** A count that is not a plain number ("1/3") is the data's alone. */
  const lessBy = (count, less) =>
    /^\d+$/u.test(count ?? "") ? String(Math.max(0, count - less) || "") : count;
  /**
   * The tabs as they are drawn: a question with an answer stays, but no more
   * in the count and the texts; one that is no longer in the data stays as long
   * as its card.
   */
  const openTabs = ({ tabs, words }, sessionId) => {
    const own = marksOf(sessionId);
    const field = replying?.sessionId === sessionId ? replying : null;
    const isKnown = (id) => tabs.some(({ items }) => hasItem(items, id));
    const over = { note: words.settled, meta: undefined, settled: true };
    /** What the data no longer have and the person still needs: a card in the message, an open field, words not added yet. */
    const kept = [
      ...Object.values(own).flatMap(({ tab, item, sent, main, back }) =>
        sent ? [] : [{ tab, item: { ...item, ...(back ? {} : { ...over, struck: true }), ...(back && main ? { struck: true } : {}) } }]),
      ...[...(field ? [field] : []), ...Object.values(draftsOf(sessionId)).filter((draft) => draft.item)]
        .filter(({ item }, nth, all) => !own[item.id] && all.findIndex((each) => each.item.id === item.id) === nth)
        .map(({ tab, item }) => ({ tab, item: { ...item, ...over, acts: undefined, quote: quoteText(item) } })),
    ].filter(({ item }) => !isKnown(item.id));
    const homeOf = (id) => (tabs.some((tab) => tab.id === id) ? id : tabs[0].id);
    const withThem = (tab) => {
      const gone = closedIn(tabs, sessionId, tab, words);
      return gone.length > 0 ? { ...tab, items: tab.items.filter(({ id }) => !gone.some(({ row }) => row.id === id)).map((item) => (item.inside ? { ...item, inside: item.inside.filter(({ id }) => !gone.some(({ row }) => row.id === id)) } : item)), closed: gone } : tab;
    };
    return tabs.map(withThem).map((tab) => {
      const settled = kept.filter((each) => homeOf(each.tab) === tab.id).map(({ item }) => item);
      const answered = tab.items.filter((item) => isAnswered(sessionId, item)).map(({ id }) => id);
      // As it was when the person began to answer it.
      const items = field ? tab.items.map((item) => (item.id === field.item.id ? field.item : item)) : tab.items;
      if (answered.length + settled.length === 0) return items === tab.items ? tab : { ...tab, items };
      return {
        ...tab,
        count: lessBy(tab.count, answered.length),
        items: [...settled, ...items],
        roll: tab.roll.filter(({ item }) => !answered.includes(item)),
        ...(tab.first > 0 ? { first: tab.first + settled.length } : {}),
      };
    });
  };
  // No event tells that the person took a card out of the message. The app changes
  // nothing on a card that is gone, and says so: it is asked when the pointer comes
  // to the panel, since each question costs a frame. An id that the app does not
  // know after another page says nothing: that card counts as there until the
  // message is sent, or empty, since nothing else tells what is in the box.
  const tidy = () => {
    if (!shownNow || !Composer.Active() || Sessions.Routed()?.id !== shownNow) return;
    const gone = [];
    let lost = false;
    for (const item of mineIn(shownNow)) {
      const card = cards[keyOf(shownNow, item)];
      if (!card) continue;
      if (Composer.UpdateAttachment(card.id, {}) !== false) card.sure = true;
      else if (card.sure) gone.push(item);
      else {
        delete cards[keyOf(shownNow, item)];
        lost = true;
      }
    }
    if (gone.length > 0) release(shownNow, gone);
    else if (lost) changed.Fire();
  };
  let checks = false;
  /** What this window's message box says about the marks of the session on the screen. */
  const check = (sessionId) => {
    if (checks) return;
    checks = true;
    task.delay(SETTLES, () => {
      checks = false;
      if (Sessions.Routed()?.id !== sessionId || !Composer.Active()) return;
      const first = !visited.has(sessionId);
      visited.add(sessionId);
      const isEmptyNow = Composer.IsEmpty();
      if (isEmptyNow) release(sessionId, mineIn(sessionId));
      // From before a start: no open window is known to have the card. The one that
      // comes back with something in its box may.
      const own = marksOf(sessionId);
      const lost = Object.keys(own).filter((item) => !own[item].sent && holders(own[item]).length === 0);
      const over = lost.filter((item) =>
        (isEmptyNow && windows.Get().length === 1) || Date.now() - own[item].at > KEPT);
      const found = first && !isEmptyNow ? lost.filter((item) => !over.includes(item)) : [];
      if (over.length > 0) unmark(sessionId, over);
      if (found.length > 0)
        setMarks(sessionId, {
          ...marksOf(sessionId),
          ...Object.fromEntries(found.map((item) => [item, { ...own[item], by: [me] }])),
        });
    });
  };
  Composer.Submitted.Connect(({ sessionId }) => {
    if (!sessionId) return;
    if (sessionId === shownNow) letClosedGo();
    const mine = mineIn(sessionId);
    const main = new Set(mine.filter((item) => isAgreed(sessionId, item)));
    if (mine.length > 0) keepBatch(sessionId, mine);
    const sent = release(sessionId, mine, true);
    const data = open.Get()[sessionId];
    if (!data || sent.length === 0) return;
    const tabs = data.tabs.map((tab) => {
      const over = tab.items.filter(({ id }) => sent.includes(id) && main.has(id)).map(({ id }) => id);
      return over.length === 0
        ? tab
        : {
            ...tab,
            count: lessBy(tab.count, over.length),
            items: tab.items.filter(({ id }) => !over.includes(id)),
            roll: tab.roll.filter(({ item }) => !over.includes(item)),
          };
    });
    put(sessionId, { ...data, tabs });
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
      asked[id] = now;
      put(id, { ...data, id: `asked-${now}`, asked: true });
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
  const rowKey = ({ tab, item }) => item ?? tab;
  /** What stands there at rest: a question that waits, else what runs, else nothing. Without its minutes, which would go on. */
  const restOf = ({ tabs }) => {
    const [needs, now] = ["needs", "now"].map((id) => tabs.find((tab) => tab.id === id));
    const question = needs?.roll.find(({ item }) => item !== undefined);
    const found =
      question ? needs.items.find(({ id }) => id === question.item) : now?.items.find(({ sign }) => sign === "run");
    return found ? { tab: question ? needs.id : now.id, item: found.id, text: found.text.slice(0, LONG_ENOUGH) } : null;
  };
  /** `text`: the row that is told now, or null; `left`: what is to be told yet, by key. */
  const begin = (id, rows, panel, rest = null) => ({
    id,
    rows,
    panel,
    rest,
    text: rows[0] ?? null,
    turn: 0,
    left: rows.slice(1).map((row) => ({ key: rowKey(row) })),
    // All was told once: no timer waits and nothing is drawn until something new comes.
    rests: false,
    over: 0,
    gone: 0,
    run: null,
  });
  let line = begin("", []);
  /** The tabs, from left to right. */
  let tabOrder = [];
  /** The text before this one, and where this one comes from: from below within a tab, else from the side of its tab. */
  let lastText = { x: 0, y: UP, gone: 0 };
  let room = 0;
  let timer = null;
  let drawn = false;
  const halts = { pointer: false, person: false, hidden: false, inactive: false };

  const cancel = () => {
    if (timer) task.cancel(timer);
    timer = null;
  };
  const go = (to) => {
    const { turn, gone, text: from } = line;
    const isWithin = !from || !to || from.tab === to.tab;
    lastText = { text: from?.text, gone, x: isWithin ? 0 : ASIDE * (tabOrder.indexOf(to.tab) < tabOrder.indexOf(from.tab) ? -1 : 1), y: isWithin ? UP : 0 };
    start("text", SNAPPY, { wait: from ? 0.05 : 0 });
    start("last", even(0.08));
    line = { ...line, text: to, turn: turn + 1, over: 0, gone: 0, run: null };
  };
  const narrow = () => windowWidth < NARROW;
  const tight = () => room > 0 && room < LEGIBLE;
  /** A narrow window has no room for the texts: nothing rolls, and the light stays. */
  const rolls = () => small.Get() && line.rows.length > 0 && !narrow();
  const isHalted = () => Object.values(halts).some(Boolean);
  /** The next one that is to be told. */
  const tell = () => {
    const [next, ...left] = line.left;
    go(line.rows.find((row) => rowKey(row) === next.key));
    line = { ...line, left, rests: false };
    if (next.isNew) start(`nudge:${line.text.tab}`, even(SMOOTH.seconds));
  };
  const settle = () => {
    const { text, rest, gone } = line;
    const isThere = text && rest && rowKey(text) === rowKey(rest) && gone === 0;
    if (isThere) line = { ...line, text: rest };
    else if (text || rest) go(rest);
    line = { ...line, rests: true };
  };
  /** All of them once more. */
  const again = () => {
    line = { ...line, left: line.rows.map((row) => ({ key: rowKey(row) })) };
    tell();
  };
  /** Seconds until the next step; null when there is none. */
  const wait = () => {
    const { text, over, run, left, rests } = line;
    if (!rolls() || isHalted()) return null;
    if (run) return run.seconds;
    // What came while the text was held.
    if (rests) return left.length > 0 ? 0 : null;
    if (tight()) return LEAST;
    if (over > 0 && !still()) return REST;
    const letters = text?.text.length ?? 0;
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
    const { over, gone, run, left, rests } = line;
    if (run) line = { ...line, gone: over, run: null };
    else if (rests || gone >= over || tight()) {
      if (left.length > 0) tell();
      else settle();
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
  App.VisibilityChanged.Connect((visible) => {
    halt("hidden", !visible);
    if (!visible || !missed) return;
    missed = false;
    if (shownNow) void refresh(shownNow);
  });
  ctx.FocusChanged.Connect((active) => halt("inactive", !active));
  App.ReducedMotionChanged.Connect(() => {
    line = { ...line, gone: 0, run: null };
    if (still()) {
      motions.clear();
      awaited.clear();
      lights.clear();
    }
    if (small.Get()) plan();
    changed.Fire();
  });
  const roll = (data, sessionId) => {
    const rows = rowsOf(data);
    tabOrder = data.tabs.map(({ id }) => id);
    const rest = restOf(data);
    const id = `${data.id}:${JSON.stringify([rows, rest])}`;
    if (line.id !== id) {
      cancel();
      if (line.panel === data.id) {
        // The same panel, newer: the person reads on where they are.
        const old = new Set(line.rows.map(rowKey));
        const news = rows.map(rowKey).filter((key) => !old.has(key)).map((key) => ({ key, isNew: true }));
        const has = (key) => rows.find((row) => rowKey(row) === key);
        const left = [...news, ...line.left.filter(({ key }) => has(key))];
        const { rests, text } = line;
        const now = rests ? rest : text && has(rowKey(text));
        const isGone = text !== null && (!now || rowKey(now) !== rowKey(text));
        line = { ...line, id, rows, rest, left };
        // What is new is told at once, unless the person holds the text: then afterwards.
        if (news.length > 0 && !isHalted()) tell();
        else if (rests ? isGone || !text : isGone && left.length === 0) settle();
        else if (isGone) tell();
        // A time in it that went on is nothing new.
        else line = { ...line, text: now ?? null };
      } else {
        // Nor does the last one's pause hold this one, or a pointer on another session's.
        halts.person = false;
        if (line.sessionId !== undefined && line.sessionId !== sessionId) halts.pointer = false;
        line = { ...begin(id, rows, data.id, rest), sessionId };
        lastText = { x: 0, y: UP, gone: 0 };
      }
    }
    drawn = true;
    // Only when there is a step to come: a deferred call draws again.
    if (!timer && wait() !== null) task.defer(plan);
  };

  // What the app does not move by itself goes on in frames of this part: one loop for
  // all of it, that ends with the last movement. `motions` has what moves now, by name.
  const motions = new Map();
  let turning = false;
  const loop = async () => {
    while (motions.size > 0) {
      changed.Fire();
      const seconds = Math.min(LONGEST_STEP, await task.wait()) / SLOWER;
      for (const [name, motion] of motions) {
        motion.time += seconds;
        if (motion.time >= motion.how.seconds && motions.get(name) === motion) motions.delete(name);
      }
    }
    turning = false;
    changed.Fire();
  };
  /** From `from` to `to`, `wait` seconds from now. Also from a drawing: the loop begins after it. */
  const start = (name, how, { from = 0, to = 1, wait: later = 0 } = {}) => {
    if (still()) return void motions.delete(name);
    motions.set(name, { how, from, to, time: -later });
    if (turning) return;
    turning = true;
    task.defer(() => void task.spawn(loop));
  };
  /** Where it is now; `rest`: where it is when it does not move. */
  const reached = (name, rest = 1) => {
    const motion = motions.get(name);
    return motion ? motion.from + (motion.to - motion.from) * sprung(motion.how, motion.time) : rest;
  };

  // How large something is, by name, as the app says once it is drawn (`ruler`). What
  // gets another size keeps the one it had (`awaited`) until the app has told the new
  // one, and goes there. Without a word of the app it stands there at once.
  const sizes = new Map();
  const awaited = new Map();
  /** A ruler with the same name and size as before is told nothing: each one that waits has its own. */
  const rulers = new Map();
  const expects = (name, from) => {
    if (still() || from === undefined) return;
    awaited.set(name, from);
    rulers.set(name, (rulers.get(name) ?? 0) + 1);
    task.defer(() =>
      task.delay(NO_WORD, () => {
        if (awaited.get(name) !== from) return;
        awaited.delete(name);
        changed.Fire();
      }));
  };
  const sized = (name, size, how = SMOOTH) => {
    sizes.set(name, size);
    const from = awaited.get(name);
    if (from === undefined) {
      // A row got its "Show more" while the panel opens: it goes on to the new height.
      const motion = name === "panel" && !folds && motions.get(name);
      if (motion) motion.to = size;
      return;
    }
    awaited.delete(name);
    if (veil?.names.includes(name)) lift();
    else if (Math.abs(from - size) > 0.5) start(name, how, { from, to: size });
    changed.Fire();
  };
  // Rows that a press shows or hides are neither new nor over: one edge goes over all of
  // them, from the first to the last, so no two lie over each other. `names`: in their order.
  /** @type {{ names: string[], opens: boolean } | null} */
  let veil = null;
  const veiled = () => veil.names.reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0);
  /** All of them have been measured: the edge goes. */
  const lift = () => {
    if (!veil.names.some((name) => awaited.has(name))) start("veil", SMOOTH, { from: 0, to: veiled() });
  };
  const isVeiled = (name) =>
    veil !== null && veil.names.includes(name) && (motions.has("veil") || (veil.opens && veil.names.some((each) => awaited.has(each))));
  /** How much of it the edge has left free. */
  const veilOver = (name) => {
    if (!motions.has("veil")) return 0;
    let free = reached("veil");
    for (const each of veil.names) {
      if (each === name) break;
      free -= sizes.get(each) ?? 0;
    }
    return Math.min(sizes.get(name) ?? 0, Math.max(0, free));
  };
  /** The size it is drawn with now; undefined: its own. */
  const sizeNow = (name) => (motions.has(name) ? reached(name) : awaited.get(name));
  const forget = (name) => {
    motions.delete(name);
    awaited.delete(name);
  };

  const rowName = (id) => `row:${id}`;
  /** The texts of a row, which open and close; its buttons stand beside them and do not move. */
  const foldName = (id) => `fold:${id}`;

  /** What is new and lit, by name, with the timer that ends it. */
  const lights = new Map();
  const light = (name) => {
    if (still()) return;
    if (lights.has(name)) task.cancel(lights.get(name));
    lights.set(name, null);
    task.defer(() =>
      lights.set(name, task.delay(LIT * SLOWER, () => {
        lights.delete(name);
        changed.Fire();
      })));
  };

  /** A color between two of the theme's; without the theme it is the last one. */
  const between = (from, to, share) => {
    if (share >= 1) return to;
    if (share <= 0) return from;
    try {
      const [first, last] = [from, to].map((name) => {
        const color = ctx.GetService("Theme").Resolve(name);
        return [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
      });
      const mixed = first.map((value, at) => Math.round(value + (last[at] - value) * share));
      return ui.hex(`#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`);
    } catch {
      return to;
    }
  };

  /** Quiet text that can be read in each theme: as faint as `name`, or as much stronger as it takes. */
  let inked = { of: "", is: {} };
  const ink = (name) => {
    const of = themeKey();
    if (inked.of !== of) inked = { of, is: {} };
    inked.is[name] ??= readableInk(name);
    return inked.is[name];
  };
  /** What is read right after the words that stand out: nearly as strong. */
  const softInk = () => {
    const quiet = ink("text-muted");
    inked.is.soft ??= quiet === "text-muted" ? between(quiet, "text-chrome", 0.65) : "text-chrome";
    return inked.is.soft;
  };
  const readableInk = (name) => {
    try {
      const Theme = ctx.GetService("Theme");
      const lightOf = (color) =>
        [0.2126, 0.7152, 0.0722].reduce((sum, part, at) => {
          const value = Number.parseInt(color.slice(1 + 2 * at, 3 + 2 * at), 16) / 255;
          return sum + part * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        }, 0);
      const [text, full, under] = [name, "text-chrome", ground()].map((each) => Theme.Resolve(each));
      const base = lightOf(under);
      for (let share = 0; share < 1; share += 0.05) {
        const mixed = [1, 3, 5].map((at) => {
          const [first, last] = [text, full].map((color) => Number.parseInt(color.slice(at, at + 2), 16));
          return Math.round(first + (last - first) * share).toString(16).padStart(2, "0");
        });
        const own = lightOf(`#${mixed.join("")}`);
        if ((Math.max(own, base) + 0.05) / (Math.min(own, base) + 0.05) >= CONTRAST) return between(name, "text-chrome", share);
      }
      return "text-chrome";
    } catch {
      return "text-muted";
    }
  };

  // The panel's height while it changes, else it is as high as what is in it.
  let folds = false;
  const height = () => sizeNow("panel") ?? (small.Get() ? BAR : (sizes.get("panel") ?? BAR));
  /** From the height it has now to that of what comes, or to the bar alone. */
  const move = (toBar = false) => {
    const from = height();
    forget("panel");
    folds = toBar;
    if (!toBar) expects("panel", from);
    else if (from > BAR) start("panel", SMOOTH, { from, to: BAR });
  };

  /** The tab that each session's panel shows: the person's choice, or the first one with something in it. */
  const chosen = {};
  let way = 1;
  const tabOf = (data, sessionId) => {
    const own = chosen[sessionId];
    const { tabs } = data;
    const field = replying?.sessionId === sessionId ? replying.item.id : null;
    return (
      // Whatever comes, the row whose field is open stays on the screen.
      (field && tabs.find(({ items }) => hasItem(items, field))) ||
      (own?.panel === data.id && tabs.find(({ id }) => id === own.tab)) ||
      tabs.find(({ count, items }) => isText(count) && items.length > 0) ||
      tabs.find(({ items }) => items.length > 0) ||
      tabs[0]
    );
  };
  const choose = (sessionId, tab) => {
    closeField();
    const data = open.Get()[sessionId];
    const at = (id) => data.tabs.findIndex((each) => each.id === id);
    way = at(tab) < at(tabOf(data, sessionId).id) ? -1 : 1;
    chosen[sessionId] = { panel: data.id, tab };
  };
  const fold = () => {
    closeField();
    move(true);
    start("arrow", SNAPPY);
    small.Set(true);
    // The person goes on typing.
    Composer.Focus();
  };
  const unfold = (sessionId, tab) => {
    cancel();
    askAnew("");
    if (tab) choose(sessionId, tab);
    move();
    start("arrow", SNAPPY);
    comes("up");
    small.Set(false);
    changed.Fire();
  };
  const pick = (sessionId, tab) => {
    if (small.Get()) unfold(sessionId, tab);
    else if (tabOf(open.Get()[sessionId], sessionId).id !== tab) {
      choose(sessionId, tab);
      move();
      comes("side");
      changed.Fire();
    }
    look(sessionId);
  };
  /** The rows of another tab, or of a panel that opens, come one a little after the other. */
  let coming = "side";
  const comes = (how) => {
    coming = how;
    start("view", even(SMOOTH.seconds + 12 * STAGGER * 2), { to: SMOOTH.seconds + 12 * STAGGER * 2 });
  };
  /** How the row `nth` of `count` is drawn on its way; nothing once it is there. */
  const wayOf = (nth, count) => {
    if (!motions.has("view")) return {};
    const time = reached("view");
    if (coming === "side") {
      const after = time - Math.min(12, nth) * STAGGER;
      // Readable from its first frame: no fade from nothing, and no two texts over each other.
      return { offset: { x: way * SLIDE * (1 - sprung(SMOOTH, after)), y: 0 }, opacity: 0.6 + 0.4 * portion(time, 0.18) };
    }
    const there = sprung(SMOOTH, time - Math.min(12, count - 1 - nth) * STAGGER * 1.6);
    return { offset: { x: 0, y: 12 * (1 - there) }, opacity: there };
  };
  /** The tabs of which the person wants to see all. */
  const whole = {};
  // Each text is one line until the person wants all of it, and a row with others inside
  // is closed. Open they stay so, by session, over each refresh; in memory only.
  const opened = new Set();
  /** How high the texts of a row were before they were opened, and those that close now. */
  const low = new Map();
  const closing = new Set();
  const isOpened = (sessionId, id) => opened.has(keyOf(sessionId, id));
  const toggle = (sessionId, id) => {
    const key = keyOf(sessionId, id);
    const name = foldName(id);
    askAnew("");
    if (!opened.delete(key)) {
      opened.add(key);
      low.set(name, sizes.get(name));
    } else if (low.get(name) !== undefined && !still()) {
      // The long text stays until the edge is over it.
      closing.add(name);
      start(name, OPENS, { from: sizeNow(name) ?? sizes.get(name), to: low.get(name) });
    }
    // What comes was there before, so it is not lit.
    showing = true;
    changed.Fire();
  };
  /** Which texts have more lines than are shown, as the app says once they are drawn. */
  const tooLong = new Map();
  /**
   * A text that is drawn anew with the key it had is told nothing, whatever happened to its room
   * meanwhile: each time that may be so (`of`: session, tab and width) all of them get another key.
   */
  let asking = { of: "", nth: 0 };
  const askAnew = (of) => {
    if (asking.of !== of) asking = { of, nth: asking.nth + 1 };
  };
  /**
   * All of a text, unseen and as wide as what is seen of it: how far it scrolls tells how many lines
   * it has. In a box one point high, so that it takes no turn of the wheel from the list. With much
   * free room under it, for the app tells nothing of what does not scroll: a text that fits again in
   * a wider window would stay cut.
   */
  const measure = (view, name, lines, node) =>
    ui.col(
      {
        key: `fits-${lines}-${asking.nth}`,
        role: "none",
        opacity: 0,
        pin: { left: 0, right: 0, top: 0 },
        h: 1,
        scrollY: true,
        onScroll: view.Handler(({ maxY }) => {
          const isCut = maxY + 1 - RULER > lines * LINE + 0.5;
          if ((tooLong.get(name) ?? false) === isCut) return;
          tooLong.set(name, isCut);
          changed.Fire();
        }),
      },
      [node, ui.box({ w: 1, h: RULER, shrink: false })],
    );

  // The person's own click, and nothing else, writes about an item: the server part takes only
  // what it offers for that item at that moment.
  const writing = new Set();
  // What such a click closed stays in its place, struck through, with "Take back", as after
  // Agree: until the person's next message, or till another session is on the screen.
  /** By item: the row, its tab, the row it lies in, the one above it and its place. `isNewest`: the data came after the click. */
  let closed = new Map();
  const letClosedGo = () => {
    if (closed.size === 0) return;
    closed = new Map();
    changed.Fire();
  };
  const closedIn = (tabs, sessionId, tab, words) =>
    [...closed.values()].flatMap((each) => {
      if (each.sessionId !== sessionId || each.tab !== tab.id) return [];
      // It waits again, whoever said so.
      if (each.isNewest && tabs.some(({ items }) => hasItem(items, each.item) || hasItem(items, each.row.id))) return [];
      const does = [{ label: words.takeBack, how: "undo", item: each.item }];
      return [{ ...each, row: { ...each.row, sign: "done", struck: true, does } }];
    });
  /** The rows `items` with what was closed among them. */
  const withClosed = (tab, items, sessionId) => {
    const rows = [...items];
    for (const { row, inside, after, at } of (tab.closed ?? []).toSorted((a, b) => a.at - b.at)) {
      const holder = rows.find(({ id }) => id === inside);
      if (holder && !isOpened(sessionId, inside)) continue;
      const before = rows.findIndex(({ id }) => id === after);
      rows.splice(before < 0 && after !== undefined ? Math.min(at, rows.length) : before + 1, 0, { ...row, under: holder !== undefined });
    }
    return rows;
  };
  const write = async (sessionId, { how, item }, words, row) => {
    if (writing.has(item)) return;
    const { tabs } = open.Get()[sessionId];
    const tab = tabOf(open.Get()[sessionId], sessionId);
    const at = Math.max(0, listed.order.indexOf(row.id));
    const inside = tab.items.find((each) => each.inside?.some(({ id }) => id === row.id))?.id;
    writing.add(item);
    changed.Fire();
    const directory = Sessions.Get(sessionId)?.directory;
    const answer = await Server.RpcAsync("workit", "mark", { sessionID: sessionId, item, how }, { directory }).catch(() => null);
    const isSaved = answer?.ok === true && (answer.json?.output ?? answer.json)?.saved === true;
    if (!isSaved) ctx.GetService("Toast").Info(words.unsaved);
    else if (how === "undo") closed.delete(item);
    else if (how !== "open") {
      closed.set(item, { sessionId, item, row, tab: tab.id, inside, after: listed.order[at - 1], at });
      // The tab stays, also when that was the last one in it.
      if (tabs.some(({ id }) => id === tab.id)) chosen[sessionId] = { panel: open.Get()[sessionId].id, tab: tab.id };
    }
    await renew(sessionId).catch(() => undefined);
    const own = closed.get(item);
    if (own) closed.set(item, { ...own, isNewest: true });
    writing.delete(item);
    changed.Fire();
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
  const isDark = () => themeKey().endsWith(":true");
  /** The ground of the app's own message box and chips, which stand out from the dark. */
  const ground = () => (isDark() ? "surface-1" : "bg-base");

  // The signs of the app's own todo list: a ring, half full, full (16 points).
  const RING = { kind: "circle", center: [8, 8], radius: 6.5, strokeWidth: 1 };
  const HALF = "M8 4a4 4 0 0 0 0 8V4Z";
  /** A disc of 4 points, so much of it, from the top on. */
  const disc = (share) => {
    if (share >= 1) return { kind: "circle", center: [8, 8], radius: 4 };
    const angle = 2 * Math.PI * share - Math.PI / 2;
    const last = `${8 + 4 * Math.cos(angle)} ${8 + 4 * Math.sin(angle)}`;
    return { kind: "path", d: `M8 8L8 4A4 4 0 ${share > 0.5 ? 1 : 0} 1 ${last}Z` };
  };
  const drawnSign = (color, ...fills) =>
    ui.canvas({
      w: 16,
      h: 16,
      shrink: false,
      viewBox: [16, 16],
      shapes: [{ ...RING, stroke: color }, ...fills.map((shape) => ({ ...shape, fill: color }))],
    });
  /** `answer`: what the person did with it, `full` for agreed and `half` for a reply; `share`: so much of a full one is drawn. */
  const signOf = ({ sign }, answer, share = 1) => {
    if (answer === "full") return drawnSign("icon-weak", ...(share > 0 ? [disc(share)] : []));
    if (answer === "half" || sign === "work") return drawnSign("status-warning", { kind: "path", d: HALF });
    // It stands: one that moved made the window draw all the time that something ran.
    if (sign === "run") return drawnSign("text-chrome", ...[5, 8, 11].map((x) => ({ kind: "circle", center: [x, 8], radius: 0.95 })));
    if (sign === "done") return drawnSign("icon-weak", disc(1));
    if (sign === "bad")
      return drawnSign(
        "status-danger",
        { kind: "rect", rect: [7.4, 4.6, 1.2, 4.2] },
        { kind: "rect", rect: [7.4, 10, 1.2, 1.2] },
      );
    // Open, and one that this file does not know.
    return drawnSign("icon-weaker");
  };
  // An item is quoted as a whole, on the app's note card: that takes a comment, and
  // has an id, so the card can be taken out or replaced.
  const Popover = ctx.GetService("Popover");
  const comment = ctx.CreateEditor("");
  // The person's own word that they do not want them: any other end of the field keeps the words.
  comment.KeyPressed.Connect(() => closeField(true));
  const quoteText = ({ quote, text, advice, note }) => quote ?? [text, advice, note].filter(Boolean).join("\n");
  /** The app's card shows the start of the text, and the title under it. */
  const attach = (text, title) => Composer.AttachNote({ title, text });
  const draftsOf = (sessionId) => (sessionId ? (drafts.Get(sessionId) ?? {}) : {});
  const setDraft = (sessionId, item, draft) => {
    const { [item]: _old, ...others } = draftsOf(sessionId);
    drafts.Set(sessionId, draft ? { ...others, [item]: draft } : others);
    marked.Set(marked.Get() + 1);
  };
  /** A card is in the message: the item has its mark. `card`: the print of its text, by which a sent message tells that it had it. */
  const setMark = (sessionId, item, id, more) => {
    const has = ({ items }) => hasItem(items, item.id);
    const { tabs } = open.Get()[sessionId];
    const tab = more.tab ?? (openTabs(open.Get()[sessionId], sessionId).find(has) ?? tabs[0]).id;
    cards[keyOf(sessionId, item.id)] = { id, sure: true };
    setMarks(sessionId, { ...marksOf(sessionId), [item.id]: { ...more, item, tab, by: [me], at: Date.now() } });
  };
  /** Its card is out of the message, as far as this window can tell. */
  const takeOut = (sessionId, item) => {
    const card = cards[keyOf(sessionId, item.id)];
    if (card && (Composer.DetachAttachment(card.id) || card.sure)) return true;
    // Not taken out: the app gave it another id meanwhile.
    tidy();
    return false;
  };
  /** The item whose field is open; `seen`: the app shows it; `typed` and `saved`: what was kept of it last, in the field and with the item; `why`: why its words are not in the message. */
  let replying = null;
  const isReplying = (sessionId, item) => replying?.sessionId === sessionId && replying.item.id === item;
  /** The words of the field are kept with the item. In another window there may be some for the same item (`other`): then both are. */
  const keepWords = (own) => {
    const { sessionId, item, tab } = own;
    const typed = comment.Text();
    if (typed === own.typed) return;
    const before = draftsOf(sessionId)[item.id]?.text;
    if (before !== undefined && before !== own.saved && before !== typed) own.other = before;
    own.typed = typed;
    own.saved = [own.other, typed].filter((each) => each?.trim()).join("\n");
    setDraft(sessionId, item.id, own.saved && { item, tab, text: own.saved });
  };
  /** They are in the message, or the person dropped them: only another window's stay. */
  const dropWords = ({ sessionId, item, tab, saved, other }) => {
    if (draftsOf(sessionId)[item.id]?.text === saved) setDraft(sessionId, item.id, other && { item, tab, text: other });
  };
  let saving = null;
  comment.Changed.Connect(() => {
    if (saving) task.cancel(saving);
    saving = replying && task.delay(PAUSE_SAVES, () => {
      saving = null;
      if (replying) keepWords(replying);
    });
  });
  /**
   * The field is closed: by the person, or since its row goes from the screen. What was typed
   * is kept for the next time, unless the person dropped it.
   */
  const stopReplying = (own, isDropped = false) => {
    if (replying !== own) return;
    if (isDropped) dropWords(own);
    else keepWords(own);
    replying = null;
    comment.SetText("");
    changed.Fire();
  };
  // No event says that the app closed the field: each frame looks (`render`).
  const closeField = (isDropped) => {
    if (!replying) return;
    const own = replying;
    stopReplying(own, isDropped);
    Popover.Close();
  };
  /** Until the field has it, what is typed goes into the message box. */
  const takeKeyboard = (own) => {
    const isWaiting = () => replying === own && !comment.Focused();
    task.spawn(async () => {
      for (let nth = 0; nth < LOOKS && isWaiting(); nth += 1) {
        comment.Focus();
        await task.wait(LOOK);
      }
    });
  };
  const takeAgain = () => {
    const own = replying;
    if (own?.seen && !halts.inactive)
      task.defer(() => replying === own && Popover.IsOpen("quote") && takeKeyboard(own));
  };
  // A press on the message box closes the field first: this is not the person's doing.
  Composer.FocusChanged.Connect((isFocused) => isFocused && takeAgain());
  // Nor is a loss right after new data came. Any other is: the Tab key goes to the button beside it.
  let drawnAt = 0;
  open.Changed.Connect(() => {
    drawnAt = Date.now();
  });
  comment.FocusChanged.Connect((isFocused) => {
    if (!isFocused && Date.now() - drawnAt < JUST * 1000) takeAgain();
  });
  const startReply = (sessionId, item, words) => {
    closeField();
    const before = marksOf(sessionId)[item.id];
    const begun = draftsOf(sessionId)[item.id]?.text ?? before?.say ?? "";
    const tab = openTabs(open.Get()[sessionId], sessionId).find(({ items }) => hasItem(items, item.id))?.id;
    if (!tab) return;
    comment.SetText(begun);
    const own = { sessionId, item, tab, typed: begun, saved: begun, seen: false };
    replying = own;
    Popover.Open({
      id: "quote",
      anchorKey: `item-${item.id}`,
      triggerKey: `reply-${item.id}`,
      align: "end",
      gap: 4,
      data: { sessionId, item, text: quoteText(item), words },
    });
    task.delay(1, () => {
      if (!own.seen) stopReplying(own);
    });
    takeKeyboard(own);
    changed.Fire();
  };
  /** Why no other answer to the item can be added; null when the message has none, or one that this window can replace. */
  const blockOf = (sessionId, item, words) => {
    const before = marksOf(sessionId)[item.id];
    if (!before || cards[keyOf(sessionId, item.id)]) return null;
    if (before.sent) return words.settled;
    return isMine(before) || holders(before).length === 0 ? words.held : words.elsewhere;
  };
  const reply = ({ sessionId, item, text, words }) => {
    const own = replying;
    if (!own) return;
    const say = comment.Text().trim();
    /** The words stay in the field, and a line under it says why. */
    const refuse = (why) => {
      own.why = why;
      changed.Fire();
    };
    const why = blockOf(sessionId, item, words);
    if (why) return refuse(why);
    const card = say ? `${text}\n\n${words.mine}: ${say}` : text;
    const id = attach(card, `${words.yours} · ${words.from}`);
    if (!id) return refuse(words.refused);
    // One answer at a time: the card of the last one goes.
    if (marksOf(sessionId)[item.id] && !takeOut(sessionId, item)) {
      Composer.DetachAttachment(id);
      return refuse(words.held);
    }
    setMark(sessionId, item, id, { kind: "reply", say, card: printOf(card), tab: own.tab });
    replying = null;
    comment.SetText("");
    dropWords(own);
    Popover.Close();
    changed.Fire();
    task.defer(() => Composer.Focus());
  };
  /** Into the message, never sent: the item, and under it what the button says. */
  const give = (sessionId, item, { label, card: name, say, main }, words) => {
    // Never twice, whatever became of its card.
    if (marksOf(sessionId)[item.id]) return changed.Fire();
    const card = `${item.text}\n${say}`;
    const id = attach(card, `${name ?? label} · ${words.from}`);
    if (!id) return;
    setMark(sessionId, item, id, { main: main === true, card: printOf(card) });
    changed.Fire();
    Composer.Focus();
  };
  const takeBack = (sessionId, item) => {
    if (takeOut(sessionId, item)) release(sessionId, [item.id]);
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
          replying?.why ? ui.text(replying.why, { size: 13, lineHeight: 16, color: "text-muted", wrap: true, w: "full" }) : null,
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
        mx: -5,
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

  /** What is not an answer has its reply as a sign, beside its text. */
  const isRaised = (act, nth) => nth === 0 && act.undo !== true && act.how !== "undo";
  const allOf = ({ items }) => items.flatMap((item) => [item, ...(item.inside ?? [])]);
  /** It has buttons at some time, so their columns are kept free. */
  const hasColumns = (item, mark) => !item.quiet && (mark !== undefined || isAsk(item) || (item.acts ?? item.does ?? []).length > 0);
  /** It has a raised button, or gets one, so that column is kept free. */
  const hasMain = (item) => isAsk(item) || item.does !== undefined || (item.acts ?? []).some(isRaised);
  /**
   * Every name that can stand in the column of the raised button, in that of the link beside it, and
   * every time of this tab: each column is as wide as its widest, so that they line up from row to row.
   * The rows inside another have a raised button of their own width (`inner`), or the longer names there
   * would take room from the questions while nobody sees them; its right edge is the same.
   */
  const columnsOf = (data, tab) => {
    const { words } = data;
    const all = allOf(tab);
    const ends = tab.items.filter((item) => !hasColumns(item));
    const of = { main: [], inner: [], last: [] };
    for (const item of all.filter(hasMain)) {
      const buttons = item.does ?? item.acts ?? [];
      const raised = tab.items.includes(item) ? of.main : of.inner;
      for (const [nth, each] of buttons.entries()) (isRaised(each, nth) ? raised : of.last).push(each.label);
      if (isAsk(item) && !item.does) (buttons.length > 0 || item.guess ? of.last : raised).push(words.reply);
    }
    return {
      main: [...new Set(of.main)],
      inner: [...new Set(of.inner)],
      last: [...new Set(of.last)],
      time: [...new Set(all.flatMap((item) => (hasColumns(item) && item.meta) || []))],
      // Of the rows without buttons: a column that no row of the tab needs is not there.
      ends: {
        time: [...new Set(ends.flatMap(({ meta }) => meta || []))],
        link: [...new Set(all.flatMap((item) => linkOf(item, data)?.label ?? []))],
        arrow: tab.items.some(({ chat, inside }) => chat || inside),
      },
    };
  };
  const NAME = { size: 13, weight: "medium", noWrap: true, color: "text-chrome" };
  const FILLS = { left: 0, right: 0, top: 0, bottom: 0 };
  /** The names, unseen: what holds them is as wide as the widest. */
  const widest = (names, style = NAME) =>
    ui.col({ key: "widest", h: LINE, clip: true, opacity: 0, role: "none" }, names.map((name) => ui.text(name, style)));
  /** The raised button in its column. */
  const mainCell = (names, { isHeld, raised: _raised, ...button }, isQuiet, style) =>
    ui.box(
      { key: "cell-main", h: 24, minW: MAIN, shrink: false, radius: 6, ...style, ...(isHeld ? { fill: "surface-press" } : {}) },
      [
        widest(names, { ...NAME, px: 9 }),
        ui.box({ key: "button", pin: FILLS }, [(isQuiet ? quietButton : mainButton)({ ...button, isHeld })]),
        // The app fades the name in its button in by itself: this one is there from the first frame.
        // It goes as that one comes, or the two would look bold.
        !isQuiet && motions.has("view") && coming === "side" && reached("view") < NAMED
          ? ui.row({ key: "name", role: "none", center: true, opacity: 1 - reached("view") / NAMED, pin: FILLS }, [ui.text(button.text, NAME)])
          : null,
      ].filter(Boolean),
    );
  /** One that is held shows its ground. */
  const mainButton = ({ isHeld, ...button }) =>
    ui.button({ size: "small", w: "full", ...(isHeld ? { variant: "ghost" } : {}), pressed: isHeld === true, ...button });
  /** In a row that is quiet the main one is raised only while the pointer or the keyboard is in the row. */
  const quietButton = (button) =>
    ui.box({ key: "quiet", w: "full", h: 24 }, [
      ui.row({ key: "rests", role: "none", center: true, pin: FILLS }, [ui.text(button.text, { ...NAME, color: ink("text-muted") })]),
      ui.box({ key: "lit", pin: FILLS, revealOnHover: true }, [mainButton(button)]),
    ]);
  /**
   * Every other button is a link: a quiet word that ends at the right edge, strong and underlined
   * under the pointer, with the keyboard on it and while its field is open. No ground, ever.
   */
  const linkButton = ({ key, text, isHeld, onPress }, style = {}) =>
    ui.row(
      {
        key,
        role: "button",
        label: text,
        focusable: true,
        cursor: "pointer",
        shrink: false,
        h: 24,
        px: REACH,
        mx: -REACH,
        align: "center",
        hoverGroup: true,
        onPress,
        ...style,
      },
      [
        ui.box({ key: "word", h: LINE, role: "none" }, [
          ui.text(text, { ...NAME, lineHeight: LINE, color: isHeld ? "text-chrome" : ink("text-muted"), hoverGroupColor: "text-chrome" }),
          ui.box({ key: "underline", role: "none", pin: { left: 0, right: 0, bottom: 0 }, h: 1, fill: "text-chrome", ...(isHeld ? {} : { revealOnHover: true }) }),
        ]),
      ],
    );
  /** What an item can be asked now: `main` is raised, `links` are the words beside it; `sign`: the reply to what is no question. */
  const buttonsOf = (view, item, data, sessionId, mark) => {
    const { words } = data;
    const key = `reply-${item.id}`;
    const isOpen = isReplying(sessionId, item.id);
    const onPress = view.Handler(() => startReply(sessionId, item, words));
    if (mark) {
      // Without its id only the person can take a card out, and what was sent is sent.
      if (!cards[keyOf(sessionId, item.id)]) return { links: [], shows: true };
      const edit = { key, text: words.edit, isHeld: isOpen, onPress };
      const back = { key: "back", text: words.takeBack, onPress: view.Handler(() => takeBack(sessionId, item)) };
      return { links: isReply(mark) ? [edit, back] : [back], shows: true };
    }
    const split = (all) => ({ main: all.find(({ raised }) => raised), links: all.filter(({ raised }) => !raised) });
    if (item.does)
      return {
        ...split(item.does.map((each, nth) => ({
          key: `does-${each.how}-${each.item}`,
          text: each.label,
          raised: isRaised(each, nth),
          isHeld: writing.has(each.item),
          onPress: view.Handler(() => void write(sessionId, each, words, item)),
        }))),
        shows: true,
      };
    if (!Composer.Quotable() || item.quiet) return { links: [], shows: true };
    const buttons = (item.acts ?? []).map((act, nth) => ({
      key: `act-${nth}-${item.id}`,
      text: act.label,
      raised: isRaised(act, nth),
      onPress: view.Handler(() => give(sessionId, item, act, words)),
    }));
    // What waits for the person shows its buttons, the rest under the pointer.
    const always = isAsk(item);
    if (always) buttons.push({ key, text: words.reply, raised: buttons.length === 0 && item.guess !== true, isHeld: isOpen, onPress });
    const sign = always
      ? null
      : ui.box({ key: "sign", radius: 6, ...(isOpen ? { fill: "surface-press" } : { revealOnHover: true }) }, [
          ui.iconButton({ key, icon: "comment", size: "small", label: words.reply, help: words.reply, pressed: isOpen, onPress }),
        ]);
    return { ...split(buttons), sign, shows: always || isOpen };
  };
  /**
   * The buttons of a row, up to its right edge, in room for each state that a press on them brings:
   * nothing moves when Agree and Reply become Edit and Take back.
   */
  const actsNode = (item, { words }, { main, links, shows }, columns, wayIn, isQuiet) => {
    const inRow = (names) => ui.row({ gap: APART, role: "none" }, names.map((name) => ui.text(name, NAME)));
    const isWritten = item.does !== undefined;
    const rooms = [
      hasMain(item)
        ? ui.row({ gap: APART, role: "none" }, [ui.box({ minW: MAIN }, [widest(columns.main, { ...NAME, px: 9 })]), widest(columns.last)])
        : null,
      inRow(hasMain(item) && !isWritten ? [words.edit, words.takeBack] : [words.takeBack]),
      isWritten ? null : inRow((item.acts ?? []).map(({ label }) => label)),
      inRow(links.map(({ text }) => text)),
    ].filter(Boolean);
    const [only] = links;
    const node = (link, nth) => linkButton(link, wayIn(nth + (main ? 1 : 0)));
    return ui.box({ key: "does", h: 24, my: (LINE - 24) / 2, shrink: false, ...(shows ? {} : { revealOnHover: true }) }, [
      ui.col({ key: "room", h: 24, clip: true, opacity: 0, role: "none" }, rooms),
      ui.row({ key: "are", pin: FILLS, justify: "end", align: "center", gap: APART }, [
        main ? mainCell(columns.main, main, isQuiet, wayIn(0)) : null,
        main && links.length < 2
          ? ui.box({ key: "cell-last", h: 24, shrink: false }, [
              widest(columns.last),
              only && ui.row({ key: "is", pin: FILLS, justify: "end", align: "center" }, [node(only, 0)]),
            ].filter(Boolean))
          : null,
        ...(main && links.length < 2 ? [] : links.map(node)),
      ].filter(Boolean)),
    ]);
  };

  const WORDS_OF = { size: 13, lineHeight: LINE, wrap: true, selectable: true };
  /** What has places to break at is not selected, or they would be copied too: a button copies it clean. */
  const inks = (text) => (breakable(text) === text ? WORDS_OF : { ...WORDS_OF, selectable: false });
  const copyOf = (view, item, words) =>
    [item.text, item.advice, item.note].some((text) => text && breakable(text) !== text)
      ? ui.iconButton({
          key: `copy-${item.id}`,
          icon: "copy",
          size: "small",
          label: words.copy,
          help: words.copy,
          revealOnHover: true,
          onPress: view.Handler(() =>
            ctx.GetService("System").CopyText([item.text, item.advice, item.note].filter(Boolean).join("\n"))),
        })
      : null;
  // The list as it was drawn last: what comes, goes or gets another state since then
  // is seen from it, whatever the reason was. `faces`: how each row looked.
  /** @type {{ of: string, order: string[] }} */
  let listed = { of: "", order: [] };
  const faces = new Map();
  const leaving = new Set();
  const letGo = (id) => {
    for (const name of [rowName(id), foldName(id), `in:${id}`, `out:${id}`, `turn:${id}`]) forget(name);
    faces.delete(id);
    leaving.delete(id);
  };
  /** The items to draw: those of the data, and those that go now where they were. `lit`: what comes is new to the person. */
  const follows = (of, given, lit) => {
    // What the data no longer have and the person still needs stays where it was: a field
    // with words in it does not go up the list under their hands.
    const known = listed.of === of ? listed.order : [];
    const stays = given.filter((item) => item.settled && known.includes(item.id));
    const items = given.filter((item) => !stays.includes(item));
    for (const item of stays) {
      const before = known.slice(0, known.indexOf(item.id)).findLast((id) => items.some((each) => each.id === id));
      items.splice(items.findIndex(({ id }) => id === before) + 1, 0, item);
    }
    const ids = items.map(({ id }) => id);
    if (listed.of !== of || still()) {
      for (const id of faces.keys()) if (listed.of !== of || !ids.includes(id)) letGo(id);
      listed = { of, order: ids };
      return items;
    }
    const hides = lit ? [] : listed.order.filter((id) => !ids.includes(id) && !leaving.has(id) && faces.has(id) && sizes.has(rowName(id)));
    if (hides.length > 0) {
      for (const id of hides) leaving.add(id);
      veil = { names: hides.map(rowName), opens: false };
      start("veil", SMOOTH, { from: veiled(), to: 0 });
    }
    const shows = lit ? [] : ids.filter((id) => !listed.order.includes(id) || leaving.has(id));
    if (shows.length > 0) {
      motions.delete("veil");
      veil = { names: shows.map(rowName), opens: true };
    }
    for (const id of listed.order) {
      if (ids.includes(id) || (leaving.has(id) && isVeiled(rowName(id)))) continue;
      if (!leaving.has(id) && faces.has(id) && sizes.has(rowName(id))) {
        leaving.add(id);
        start(rowName(id), SMOOTH, { from: sizeNow(rowName(id)) ?? sizes.get(rowName(id)), to: 0 });
        start(`out:${id}`, even(0.18));
      }
      if (!motions.has(rowName(id)) || !leaving.has(id)) letGo(id);
    }
    for (const id of ids) {
      if (listed.order.includes(id) && !leaving.has(id)) continue;
      letGo(id);
      expects(rowName(id), 0);
      if (!lit) continue;
      start(`in:${id}`, even(SNAPPY.seconds), { to: SNAPPY.seconds, wait: 0.07 });
      light(rowName(id));
    }
    // What goes stays behind the one that it was behind.
    const order = [...ids];
    listed.order.forEach((id, at) => {
      if (!leaving.has(id)) return;
      const before = listed.order.slice(0, at).findLast((each) => order.includes(each));
      order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id);
    });
    listed = { of, order };
    return order.map((id) => items.find((each) => each.id === id) ?? faces.get(id).item);
  };

  /** The helper's own chat, in a tab of the app: Escape or its "Main session" leads back. */
  const openChat = (id) => ctx.GetService("Tabs").Open({ sessionId: id });
  /** "Show more" and "Show less" in one place under the text, as wide as the longer one. */
  const moreButton = (view, { words }, sessionId, id, isWide) => {
    const SMALL = { size: 12, lineHeight: 16, noWrap: true, color: ink("text-muted") };
    return ui.row({ key: "foot", mt: 4 }, [
      ui.box(
        {
          key: `more-${id}`,
          role: "button",
          label: isWide ? words.less : words.more,
          focusable: true,
          cursor: "pointer",
          shrink: false,
          // Its press reaches into the free room around the word, which nothing else needs.
          h: 24,
          my: -4,
          mx: -6,
          px: 6,
          py: 4,
          radius: 4,
          hoverGroup: true,
          onPress: view.Handler(() => toggle(sessionId, id)),
        },
        [
          ui.col({ h: 16, clip: true, opacity: 0, role: "none" }, [words.more, words.less].map((text) => ui.text(text, SMALL))),
          ui.row({ key: "word", pin: { left: 6, right: 6, top: 4 } }, [ui.text(isWide ? words.less : words.more, { ...SMALL, hoverGroupColor: "text-chrome" })]),
        ],
      ),
    ]);
  };

  const itemRow = (view, given, data, sessionId, shared, placed) => {
    const columns = given.under ? { ...shared, main: shared.inner } : shared;
    const goes = leaving.has(given.id);
    const { id } = given;
    const last = faces.get(id);
    // What goes keeps the look it had.
    const { item, mark } = goes ? last : { item: given, mark: marksOf(sessionId)[id] };
    const { words } = data;
    const place =
      mark && !mark.sent && !cards[keyOf(sessionId, id)] && (isMine(mark) || holders(mark).length === 0 ? words.held : words.elsewhere);
    const isOpen = isReplying(sessionId, id);
    /** The person's own words, in place of the recommendation. */
    const own = isReply(mark) &&
      (mark.say ? { label: words.yours, said: mark.say.replace(/\s+/gu, " ") } : mark.sent ? { said: words.yours } : !place && { said: words.quoted });
    const waits = mark && !mark.sent && queued(sessionId, item.id) && words.waiting;
    const note = place || waits
      ? [item.settled && item.note, place, waits].filter(Boolean).join(". ")
      : own && !item.settled
        ? undefined
        : item.note;
    const advice = item.advice && !place && !waits && !item.settled && { label: words.recommended, said: item.advice };
    /** What stands under its words. */
    const under = [
      own || advice ? { key: "advice", ...(own || advice) } : null,
      note ? { key: "note", said: note } : null,
    ].filter(Boolean);
    const over = item.struck === true || mark?.main === true;
    /** A press on the row opens something: only then it lights up under the pointer. */
    const opens =
      !goes && item.chat ? () => openChat(item.chat) : !goes && item.inside ? () => toggle(sessionId, id) : null;
    const link = linkOf(item, data);
    const kind = mark?.main ? "full" : isReply(mark) || isOpen ? "half" : "";
    const name = rowName(id);
    const sub = under.map(({ label, said }) => `${label ?? ""} ${said}`).join("\n");
    const folding = foldName(id);
    if (closing.has(folding) && !motions.has(folding)) {
      closing.delete(folding);
      sizes.set(folding, low.get(folding));
    }
    /** All of its words are shown. */
    const isWide = (isOpened(sessionId, id) || closing.has(folding)) && item.inside === undefined;
    const isCut = !isWide && ["text", ...under.map(({ key }) => key)].some((each) => tooLong.get(`${name}:${each}`));
    const face = { item, mark, kind, over, isWide, line: sub, under, isOwn: Boolean(own), has: `${kind === "full" || isReply(mark)}${item.does?.[0].how}`, sign: item.sign, was: last?.was };
    if (last && !goes) {
      if (last.isWide !== isWide && isWide && !awaited.has(folding)) expects(folding, sizeNow(folding) ?? sizes.get(folding));
      if (last.kind !== kind || last.over !== over || last.line !== sub || last.has !== face.has) {
        face.was = last;
        if (last.kind !== kind || last.over !== over || last.isOwn !== face.isOwn) start(`turn:${id}`, even(TURN), { to: TURN });
        if (!awaited.has(name)) expects(name, sizeNow(name) ?? sizes.get(name));
      }
    }
    if (!goes) faces.set(id, face);
    const { was } = face;
    if (was) was.was = undefined;
    const turns = was !== undefined && motions.has(`turn:${id}`);
    const time = turns ? reached(`turn:${id}`) : TURN;
    const isUnder = isVeiled(name);
    const high = isUnder ? veilOver(name) : sizeNow(name);
    const isComing = motions.has(`in:${id}`);
    const foldHigh = sizeNow(folding);
    const inside = isComing ? reached(`in:${id}`) : 1;
    const fadesOut = goes && !isUnder;
    const outside = fadesOut ? reached(`out:${id}`, 1) : 0;
    const grown = isComing ? sprung(SNAPPY, inside) : 1;
    const fades = isComing ? portion(inside, 0.18) : 1 - outside;

    const signs = [
      turns && (was.kind !== kind || was.sign !== item.sign) && time < 0.18
        ? ui.box({ key: "was", pin: { left: 0, top: 0 }, opacity: 1 - time / 0.18 }, [signOf(was.item, was.kind)])
        : null,
      ui.box(
        {
          key: "is",
          ...(turns && was.kind !== kind && time < 0.6
            ? kind === "full"
              ? { scale: 1 + 0.16 * Math.sin(Math.PI * portion(time - 0.24, 0.3)) }
              : { scale: 0.7 + 0.3 * sprung(SNAPPY, time), opacity: Math.min(1, sprung(SNAPPY, time)) }
            : {}),
        },
        [signOf(item, kind, turns && was.kind !== kind ? soft(portion(time, 0.32)) : 1)],
      ),
    ];

    // The line runs through the words, letter by letter: the app draws it only as a
    // part of the text, and so it is right on every line of it.
    const text = breakable(item.text);
    const struck = turns && was.over !== over ? (over ? soft(portion(time - 0.11, 0.3)) : 1 - soft(portion(time, 0.3))) : over ? 1 : 0;
    const letters = Array.from(text);
    const first = Math.round(letters.length * struck);
    /** What was asked before is quiet until the pointer or the keyboard is in its row. */
    const isQuiet = given.under === true && !over && !mark && !isOpen;
    const strong = item.quiet ? "text-muted" : isQuiet ? ink("text-muted") : "text-chrome";
    const upTo = (lines) => (isWide ? {} : { maxLines: lines });
    // What waits for an answer stands out, what may be no question does not.
    const weight = isAsk(item) && !item.guess ? { weight: "medium" } : {};
    const style = { ...inks(item.text), ...weight, ...upTo(LINES.text), ...(isQuiet ? { hoverGroupColor: "text-chrome" } : {}), ...(opens ? { selectable: false } : {}), w: "full", enter: "none", exit: "none", key: struck > 0 ? "over" : "text", color: between(strong, "text-faint", turns && was.over !== over ? (over ? portion(time, 0.3) : 1 - portion(time, 0.3)) : struck) };
    const wordsNode =
      struck > 0
        ? ui.rich(
            [
              { text: letters.slice(0, first).join(""), strike: true },
              // The line does not go on over what only fills the last one.
              { text: letters.slice(first).join("") + TAIL },
            ],
            style,
          )
        : ui.text(text + TAIL, style);

    const saysOf = ({ label, said }, more) => {
      const shown = breakable(said) + TAIL;
      const quiet = over ? "text-faint" : isQuiet ? ink("text-faint") : ink("text-muted");
      const looks = { ...inks(said), w: "full", ...more };
      if (!label) return ui.text(shown, { ...looks, color: quiet });
      const color = over ? "text-faint" : isQuiet ? ink("text-faint") : softInk();
      return ui.rich([{ text: `${label}: `, color: quiet }, { text: shown }], { ...looks, color, ...(isQuiet ? { hoverGroupColor: softInk() } : {}) });
    };
    const linesOf = (all) => ui.col({ w: "full", gap: 2 }, all.map((each) => saysOf(each, { key: each.key, ...upTo(LINES[each.key]) })));
    const changes = turns && was.line !== sub;
    const lineIn = changes ? sprung(SNAPPY, time - 0.05) : 1;
    const lines =
      sub || (changes && was.line && time < 0.08)
        ? ui.box({ key: "line", w: "full" }, [
            changes && was.line && time < 0.08
              ? ui.box({ key: "was", pin: { left: 0, right: 0, top: 0 }, offset: { x: 0, y: -8 * (time / 0.08) }, opacity: 1 - time / 0.08 }, [
                  linesOf(was.under),
                ])
              : null,
            sub
              ? ui.box(
                  { key: "is", w: "full", ...(changes && lineIn !== 1 ? { offset: { x: 0, y: 8 * (1 - lineIn) }, opacity: Math.min(1, lineIn) } : {}) },
                  [linesOf(under)],
                )
              : null,
          ])
        : null;
    const wayIn = (nth) => {
      if (!turns || was.has === face.has) return {};
      const there = sprung(SMOOTH, time - 0.04 * nth);
      return there === 1 ? {} : { offset: { x: 6 * (1 - there), y: 0 }, opacity: there };
    };
    return ui.box(
      { key: `slot-${id}`, w: "full", ...(high === undefined ? {} : { h: high, ...(isComing || fadesOut ? {} : { clip: true }) }), ...placed },
      [
        ui.row(
          {
            key: `item-${id}`,
            // What goes is over already for who does not see it.
            role: goes ? "none" : "listitem",
            // What comes and goes has its foot where it will be, or was; what gets longer its head.
            ...(high === undefined ? { w: "full" } : { pin: { left: 0, right: 0, [isComing || fadesOut ? "bottom" : "top"]: 0 } }),
            ...(isComing || fadesOut ? { opacity: Math.max(0, fades), scale: isComing ? 0.98 + 0.02 * grown : 1 - 0.03 * outside, offset: { x: 0, y: 10 * (1 - grown) } } : {}),
            px: 8,
            py: 7,
            radius: 6,
            ...(isOpen ? { fill: "surface-hover" } : {}),
            ...(opens
              ? { hover: "surface-hover", cursor: "pointer", onPress: view.Handler(opens) }
              : {}),
            ...(given.under ? { pl: 8 + SIGN } : {}),
            hoverGroup: true,
          },
          [
            isQuiet ? ui.box({ key: "lit", role: "none", pin: FILLS, radius: 6, fill: "surface-hover", revealOnHover: true }) : null,
            lights.has(name)
              ? ui.box({ key: "new", pin: FILLS, radius: 6, fill: "surface-hover", enter: "fade spring:0.3", exit: "fade spring:0.75" })
              : null,
            ruler(view, `high-${rulers.get(name) ?? 0}`, "y", (size) => sized(name, size)),
            ui.box({ key: "sign", w: 16, h: 16, mt: (LINE - 16) / 2, mr: SIGN - 16, shrink: false }, signs),
            ui.col({ key: "says", grow: 1, shrink: true, minW: 0 }, [
              // A clean edge goes over the texts, and what stands under them goes with it.
              ui.box({ key: "fold", w: "full", ...(foldHigh === undefined ? {} : { h: foldHigh, clip: true }) }, [
                ...(isWide || goes
                  ? []
                  : [
                      measure(view, `${name}:text`, LINES.text, ui.text(text + TAIL, { ...WORDS_OF, ...weight, color: "text-chrome", selectable: false, shrink: false, w: "full" })),
                      ...under.map((each) =>
                        ui.box({ key: `all-${each.key}`, role: "none", pin: { left: 0, right: 0, top: 0 } }, [
                          measure(view, `${name}:${each.key}`, LINES[each.key], saysOf(each, { selectable: false, shrink: false })),
                        ])),
                    ]),
                ui.col({ key: "all", gap: 2, ...(foldHigh === undefined ? { w: "full" } : { pin: { left: 0, right: 0, top: 0 } }) }, [
                  ruler(view, `fold-${rulers.get(folding) ?? 0}`, "y", (size) => sized(folding, size, OPENS)),
                  ui.box({ key: "words", w: "full" }, [wordsNode]),
                  lines,
                ]),
              ]),
              isWide || isCut ? moreButton(view, data, sessionId, id, isOpened(sessionId, id)) : null,
            ]),
            ...rightOf(view, item, data, sessionId, { mark, columns, wayIn, isQuiet, opens, link, fadesOut }),
          ],
        ),
      ],
    );
  };
  /**
   * What stands at the right of a row, all of it on the first line, so that nothing there moves when
   * the text gets longer: the time and the buttons in their columns; without buttons the time, the
   * link and the arrow, in columns of their own that are the same in each row of the tab.
   */
  const rightOf = (view, item, data, sessionId, { mark, columns, wayIn, isQuiet, opens, link, fadesOut }) => {
    const { words } = data;
    const { id, meta } = item;
    const inColumns = hasColumns(item, mark);
    const buttons = fadesOut ? null : buttonsOf(view, item, data, sessionId, mark);
    const TIME = { size: 13, lineHeight: LINE, color: ink("text-faint"), tabular: true };
    const time = meta && ui.text(meta, { ...TIME, key: "meta", truncate: true, ...(inColumns ? { noWrap: true } : { shrink: true, maxW: WIDEST }) });
    // The keyboard's stop of the row: a row that takes the keyboard would keep it from the buttons inside.
    const arrowNode = opens
      ? ui.box(
          {
            key: `opens-${id}`,
            role: "button",
            label: item.chat ? `${item.text}. ${words.chat}` : item.text,
            ...(item.chat ? { help: words.chat } : {}),
            focusable: true,
            w: 16,
            h: 16,
            mx: item.chat ? -6 : -INSET,
            radius: 4,
            shrink: false,
            onPress: view.Handler(opens),
          },
          [
            item.chat
              ? ui.icon("go", { size: 16, color: "icon-weaker", hoverGroupColor: "icon-base" })
              : ui.canvas({ w: 16, h: 16, viewBox: [16, 16], shapes: arrow(isOpened(sessionId, id) ? 1 : 0) }),
          ],
        )
      : null;
    /** A column whose words end at one edge, as wide as the longest in the tab. */
    const column = (key, texts, node) =>
      ui.box({ key: `end-${key}`, h: LINE, shrink: false }, [
        ui.col({ h: LINE, clip: true, opacity: 0, role: "none" }, texts.map((each) => ui.text(each, { ...TIME, truncate: true, maxW: WIDEST }))),
        node ? ui.row({ key: "is", justify: "end", align: "center", pin: FILLS }, [node]) : null,
      ].filter(Boolean));
    const { ends } = columns;
    const isFull = !item.quiet && (!inColumns || link);
    /** Lined up from the right edge: a column that is free is kept only behind something of this row. */
    const inLine = [
      isFull && !inColumns && ends.time.length > 0 ? { has: time, node: () => column("time", ends.time, time) } : null,
      isFull && ends.link.length > 0 ? { has: link, node: () => column("link", ends.link, link ? linkNode(view, link) : null) } : null,
      // As wide as its line, which ends at the edge.
      (isFull && ends.arrow) || arrowNode
        ? { has: arrowNode, node: () => ui.row({ key: "end-arrow", w: 16 - 2 * INSET, h: LINE, shrink: false, justify: "end", align: "center" }, [arrowNode].filter(Boolean)) }
        : null,
    ].filter(Boolean);
    const from = inLine.findIndex(({ has }) => has);
    const atEnd = from < 0 ? [] : inLine.slice(from).map(({ node }) => node());
    const signs = [fadesOut ? null : copyOf(view, item, words), buttons?.sign].filter(Boolean);
    if (!inColumns && atEnd.length + signs.length === 0) return [];
    const clear = narrow() ? CLOSE : CLEAR;
    return [
      // What shows only under the pointer stands in the free room before the columns.
      ui.row({ key: "clear", w: Math.max(clear, 24 * signs.length + (signs.length > 0 ? INSET : 0)), h: 24, my: (LINE - 24) / 2, shrink: false, justify: "end", pr: signs.length > 0 ? INSET : 0 }, signs),
      inColumns && time && !narrow()
        ? ui.box({ key: "time", h: LINE, pr: APART, shrink: false }, [
            widest(columns.time, { ...TIME, noWrap: true }),
            ui.row({ key: "is", justify: "end", pin: { left: 0, right: APART, top: 0 } }, [time]),
          ])
        : null,
      inColumns && buttons ? actsNode(item, data, buttons, columns, wayIn, isQuiet) : null,
      atEnd.length > 0 ? ui.row({ key: "ends", h: LINE, gap: NEAR, shrink: false, align: "center", ...(inColumns ? { ml: NEAR } : {}) }, atEnd) : null,
    ].filter(Boolean);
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

  /** How far the list on the screen is scrolled (`of`: session and tab), how high it may be and whether there is more of it below. */
  let edge = { of: "", at: 0, room: 0, isMore: false };
  const looksBelow = () => {
    const isMore = SIDE + (sizes.get("list") ?? 0) + 4 - edge.room - edge.at > HARDLY;
    if (isMore === edge.isMore) return;
    edge.isMore = isMore;
    changed.Fire();
  };
  /** The rows that come now were there before, behind a button. */
  let showing = false;
  const content = (view, data, sessionId, tab) => {
    const key = `${data.id}-${tab.id}`;
    const cut = tab.first > 0 && isText(tab.more) && whole[key] !== true;
    const upTo = replying?.sessionId === sessionId ? tab.items.findIndex(({ id }) => id === replying.item.id) + 1 : 0;
    const least = Math.max(tab.first ?? 0, upTo);
    const shown = (items) =>
      items.flatMap((item) =>
        item.inside && isOpened(sessionId, item.id)
          ? [item, ...item.inside.map((each) => ({ ...each, under: true }))]
          : [item]);
    // A row with others inside is the last one, whether all of the tab is shown or not.
    const [first, rest] = [tab.items.slice(0, cut ? least : undefined), cut ? tab.items.slice(least).filter(({ inside }) => inside) : []];
    askAnew(`${sessionId}\n${tab.id}\n${windowWidth}`);
    const items = follows(`${sessionId}\n${tab.id}`, withClosed(tab, shown([...first, ...rest]), sessionId), !showing);
    showing = false;
    const columns = columnsOf(data, tab);
    const highest = Math.max(BAR, Math.min(TALL, Math.round(windowHeight * SHARE) - BAR));
    const of = `${sessionId}\n${tab.id}`;
    if (edge.of !== of) edge = { of, at: 0, room: highest, isMore: false };
    if (edge.room !== highest) {
      edge.room = highest;
      task.defer(looksBelow);
    }
    return ui.box(
      {
        key: `view-${tab.id}`,
        w: "full",
      },
      [
        ui.col(
          {
            key: "scroll",
            w: "full",
            maxH: highest,
            scrollY: true,
            onScroll: view.Handler(({ y }) => {
              edge.at = y;
              looksBelow();
            }),
            focusable: true,
            px: SIDE,
            pt: SIDE,
            pb: 4,
          },
          [
            ui.col({ key: "list", w: "full", shrink: false }, [
              items.length === 0
                ? ui.row({ w: "full", gap: SIGN - 16, px: 8, py: 7, ...wayOf(0, 1) }, [
                    signOf({ sign: "done" }),
                    ui.text(tab.none, { size: 13, lineHeight: 16, color: "text-muted" }),
                  ])
                : ui.frame(
                    // One stop of the Tab key; the arrows go from one button to the next.
                    { role: "list", label: tab.name, w: "full", focusGroup: true },
                    items.map((item, nth) => itemRow(view, item, data, sessionId, columns, wayOf(nth, items.length))),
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
                        showing = true;
                        changed.Fire();
                      }),
                    }),
                  ])
                : null,
              // Another key each time that the list is drawn anew, as the texts have it (`askAnew`).
              ruler(view, `long-${asking.nth}`, "y", (size) => {
                sizes.set("list", size);
                looksBelow();
              }),
            ].filter(Boolean)),
          ],
        ),
        edge.isMore ? fade("bottom", 0, { left: 0, right: 0, h: FADE + NEAR }) : null,
      ],
    );
  };

  /** No name of a tab, state or link takes more. */
  const LABEL = { size: 13, lineHeight: 16, truncate: true, maxW: WIDEST };
  // Each edge of the light moves by itself, the one in front runs ahead. It lies under the
  // words, in a row of its own, so none is ever covered, and what `matched` draws over all
  // that came before it is not needed. How wide each tab is says a ruler in its place.
  let lightAt;
  let lightFrom = [0, 0];
  const edgesOf = ({ tabs }, id) => {
    let left = 0;
    for (const tab of tabs) {
      const wide = sizes.get(`tab:${tab.id}`);
      if (wide === undefined) return null;
      if (tab.id === id) return [left, left + wide];
      left += wide;
    }
    return null;
  };
  const lightNow = (data, id) => {
    const to = edgesOf(data, id);
    return to && ["left", "right"].map((side, at) => lightFrom[at] + (to[at] - lightFrom[at]) * reached(`light:${side}`));
  };
  /** The numbers beside the tabs, as they were drawn last, and the ones before those. */
  let numbered = { of: undefined, is: {} };
  const rolled = ({ tabs }, sessionId) => {
    const isKnown = numbered.of === sessionId;
    const is = {};
    for (const { id, count = "" } of tabs) {
      const last = isKnown ? numbered.is[id] : undefined;
      is[id] = last && last.count === count ? last : { count, was: last?.count ?? "", up: (Number.parseFloat(count) || 0) >= (Number.parseFloat(last?.count) || 0) ? 1 : -1 };
      if (!last || last.count === count) {
        if (!last) for (const name of [`number:${id}`, `wide:${id}`]) forget(name);
        continue;
      }
      const name = `wide:${id}`;
      const wide = last.count ? (sizeNow(name) ?? sizes.get(name)) : 0;
      start(`number:${id}`, ROLL);
      if (count) expects(name, wide);
      else if (wide) start(name, SMOOTH, { from: wide, to: 0 });
      if (count) light(`number:${id}`);
    }
    numbered = { of: sessionId, is };
  };
  /**
   * The tabs, with a light that goes to the one that is shown: under them a row that
   * is as wide by the same words, unseen.
   */
  const tabBar = (view, data, sessionId, lit) => {
    if (lit !== lightAt) {
      const from = lightAt === undefined || still() || narrow() ? null : lightNow(data, lightAt);
      const to = edgesOf(data, lit);
      lightAt = lit;
      if (from && to) {
        lightFrom = from;
        start("light:left", to[0] > from[0] ? TRAIL : LEAD);
        start("light:right", to[0] > from[0] ? LEAD : TRAIL);
      } else for (const side of ["left", "right"]) motions.delete(`light:${side}`);
    }
    rolled(data, sessionId);
    const moves = motions.has("light:left") || motions.has("light:right");
    const [left, right] = (moves && lightNow(data, lit)) || [];
    const place = { shrink: false, h: TAB, px: narrow() ? 4 : 10, align: "center" };
    const lightLook = { radius: 6, fill: isDark() ? "surface-2" : "surface-1", ...(isDark() ? {} : { border: "border-weak" }) };
    const name = (text, own) =>
      ui.text(text, {
        ...LABEL,
        weight: "medium",
        color: own ? "text-chrome" : "text-muted",
        hoverGroupColor: "text-chrome",
      });
    const COUNT = { ...LABEL, tabular: true };
    const quiet = { ...COUNT, color: "text-muted" };
    /** The room of a number, that gets wider and narrower with it. */
    const numberBox = (id, count, draws) => {
      const wide = sizeNow(`wide:${id}`);
      if (!count && wide === undefined) return null;
      return ui.box({ key: "number", h: 16, shrink: false, ...(wide === undefined ? {} : { w: wide }), ...(draws && motions.has(`number:${id}`) ? { clip: true } : {}) }, draws ? numbersIn(id) : [
        count ? ui.row({ key: `n-${count}`, pl: 6, ...(wide === undefined ? {} : { pin: { left: 0, top: 0 } }) }, [
          ui.text(count, quiet),
          ruler(view, `wide-${rulers.get(`wide:${id}`) ?? 0}`, "x", (size) => sized(`wide:${id}`, size)),
        ]) : null,
      ]);
    };
    const numbersIn = (id) => {
      const { count, was, up } = numbered.is[id];
      const there = reached(`number:${id}`);
      const isRolling = motions.has(`number:${id}`);
      const isLit = lights.has(`number:${id}`);
      const row = (key, more, children) => ui.row({ key, pl: 6, enter: "none", exit: "none", ...more }, children);
      return [
        isRolling && was ? row("was", { pin: { left: 0, top: 0 }, offset: { x: 0, y: -16 * up * there }, opacity: Math.max(0, 1 - there) }, [ui.text(was, quiet)]) : null,
        count
          ? row("is", isRolling ? { offset: { x: 0, y: 16 * up * (1 - there) } } : {}, [
              // Lit for a moment: the one color fades into the other in the same place.
              ui.text(count, { ...COUNT, key: isLit ? "lit" : "quiet", color: isLit ? "text-chrome" : "text-muted", ...(still() ? {} : isLit ? { exit: "fade spring:0.6" } : { enter: isRolling || !was ? "none" : "fade spring:0.6" }) }),
            ])
          : null,
      ];
    };
    const under = data.tabs.map(({ id, name: text, count }) =>
      ui.row({ ...place, key: `under-${id}`, role: "none" }, [
        id === lit && !moves ? ui.box({ key: "light", pin: { left: 0, right: 0, top: 0, bottom: 0 }, ...lightLook }) : null,
        ruler(view, "wide", "x", (size) => void sizes.set(`tab:${id}`, size)),
        ui.row({ opacity: 0 }, [name(text, false), numberBox(id, count, false)]),
      ]),
    );
    const tabs = data.tabs.map(({ id, name: text, count }) =>
      ui.row(
        {
          ...place,
          key: `tab-${id}`,
          role: "tab",
          ...(motions.has(`nudge:${id}`) ? { scale: 1 + 0.05 * Math.sin(Math.PI * reached(`nudge:${id}`)) } : {}),
          label: count ? `${text} ${count}` : text,
          focusable: true,
          radius: 6,
          hoverGroup: true,
          onPress: view.Handler(() => pick(sessionId, id)),
        },
        [name(text, id === lit), numberBox(id, count, true)],
      ),
    );
    return ui.box(
      { key: "tabs", h: TAB, shrink: true, minW: 0, ...(narrow() ? { scrollX: true } : {}) },
      [
        moves && left !== undefined ? ui.box({ key: "moving", pin: { left: Math.min(left, right), top: 0 }, w: Math.abs(right - left), h: TAB, ...lightLook }) : null,
        ui.row({ key: "under" }, under),
        ui.frame({ key: "over", direction: "row", focusGroup: true, pin: { left: 0, top: 0 } }, tabs),
      ],
    );
  };

  /** A text that goes on beyond its room fades there; without the color it is cut. */
  const fade = (side, angle, { h = TAB, ...across } = { top: 0 }) => {
    try {
      const color = ctx.GetService("Theme").Resolve(ground()).slice(0, 7);
      return ui.box({
        key: side,
        ...("left" in across ? {} : { w: FADE }),
        h,
        pin: { [side]: 0, ...across },
        gradient: [ui.hex(color), ui.hex(`${color}00`)],
        angle,
      });
    } catch {
      return null;
    }
  };
  /** The text in the small bar: it stands, goes by, or stands where it was stopped. */
  const rollingText = ({ text: row, over, gone, run, turn }) => {
    const STYLE = { size: 13, lineHeight: 16, color: "text-muted", noWrap: true };
    if (!row) return null;
    if (line.rests) return ui.text(row.text, { ...STYLE, key: "cut", w: "full", fadeOut: true });
    const text = ui.text(row.text, { ...STYLE, key: "text" });
    if (gone === 0 && !run) return text;
    const slide = run && { loop: `slide:${run.seconds / CUT}:${(gone - over) / MOVER}:0` };
    return ui.row({ key: "gone", w: MOVER, shrink: false, offset: { x: -gone, y: 0 } }, [
      ui.row({ key: `run${turn}:${gone}`, w: MOVER, shrink: false, ...slide }, [text]),
    ]);
  };
  const rolling = (view, data, sessionId) => {
    const { text: row, turn, over, gone, run } = line;
    const glides = !tight() && !line.rests;
    const there = reached("text");
    const out = reached("last");
    const leaves = motions.has("last") && lastText.text !== undefined;
    return ui.row(
      {
        key: "roll",
        ...(row
          ? { role: "button", label: row.text, help: data.words.open, onPress: view.Handler(() => pick(sessionId, row.tab)) }
          : { role: "none" }),
        grow: 1,
        shrink: true,
        w: 0,
        minW: 0,
        h: TAB,
        ml: 10,
        clip: true,
        exit: "none",
      },
      [
        leaves ? ui.row({ key: "last", pin: { left: 0, top: 0 }, h: TAB, align: "center", enter: "none", exit: "none", offset: { x: -lastText.gone - lastText.x * out, y: -lastText.y * out }, opacity: 1 - out }, [
          ui.text(lastText.text, { size: 13, lineHeight: 16, color: "text-muted", noWrap: true }),
        ]) : null,
        ui.row(
          {
            key: `text${turn}`,
            w: "full",
            h: TAB,
            align: "center",
            ...(there === 1 ? {} : { offset: { x: lastText.x * (1 - there), y: lastText.y * (1 - there) }, opacity: Math.min(1, Math.max(0, there)) }),
            ...(line.rests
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

  /** The app has no icon for these. */
  const PAUSE = [
    { kind: "rect", rect: [5.4, 5, 1.6, 6] },
    { kind: "rect", rect: [9, 5, 1.6, 6] },
  ];
  const RESUME = [{ kind: "polygon", points: [[6, 4.5], [11.5, 8], [6, 11.5]] }];
  /**
   * A chevron, down at 0 and up at 1. Not the app's icon turned with `rotate`:
   * what is turned costs each frame of the window, also at rest.
   */
  const arrow = (part) => {
    const angle = Math.PI * part;
    const points = [[-3.5, -1.75], [0, 1.75], [3.5, -1.75]].map(([x, y]) => [
      8 + x * Math.cos(angle) - y * Math.sin(angle),
      8 + x * Math.sin(angle) + y * Math.cos(angle),
    ]);
    return [{ kind: "polyline", points, color: "icon-base", width: 1 }];
  };
  const drawnButton = (key, name, shapes, onPress) =>
    ui.row(
      {
        key,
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
        onPress,
      },
      [ui.canvas({ w: 16, h: 16, viewBox: [16, 16], shapes })],
    );
  /** At rest it is the one that starts: all of them once more. */
  const pauseButton = (view, words) => {
    const stands = halts.person || line.rests;
    return drawnButton(
      "pause",
      stands ? words.resume : words.pause,
      (stands ? RESUME : PAUSE).map((shape) => ({ ...shape, fill: "icon-weak" })),
      view.Handler(() => {
        if (line.rests) again();
        halts.person = stands;
        halt("person", !stands);
      }),
    );
  };

  const bar = (view, data, sessionId, lit) => {
    const isSmall = small.Get();
    const { words } = data;
    const turned = reached("arrow");
    return ui.row({ key: "bar", w: "full", h: BAR, px: SIDE, align: "center" }, [
      tabBar(view, data, sessionId, lit),
      rolls() ? rolling(view, data, sessionId) : ui.spacer({ key: "gap" }),
      isSmall || narrow() || data.away === ""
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
      // Its arrow ends where the rows end.
      ui.row({ key: "fold", mr: -2, shrink: false }, [drawnButton(
        "size",
        isSmall ? words.open : words.small,
        arrow(isSmall ? turned : 1 - turned),
        view.Handler(() => {
          if (!small.Get()) return fold();
          unfold(sessionId, rolls() ? line.text?.tab : undefined);
          look(sessionId);
        }),
      )]),
    ]);
  };

  const panel = (view, data, sessionId) => {
    const isSmall = small.Get();
    const tab = tabOf(data, sessionId);
    const lit = (rolls() && line.text?.tab) || tab.id;
    const high = sizeNow("panel");
    const cuts = isSmall && high === undefined ? {} : { clip: RADIUS };
    return ui.frame(
      {
        key: "panel",
        role: "region",
        label: data.title,
        w: "full",
        fill: ground(),
        radius: RADIUS,
        shadow: "raised",
        onHover: view.Handler(({ entered }) => {
          if (entered) tidy();
          halt("pointer", entered === true);
        }),
        // Small, the key goes on to the app.
        ...(isSmall ? {} : { keys: ["Escape"], onKey: view.Handler(fold) }),
      },
      [
        // Its foot stays where it is: what is cut while it moves is the top.
        ui.box({ key: "frame", w: "full", ...cuts, ...(high === undefined ? {} : { h: high }) }, [
          ui.col({ key: "in", ...(high === undefined ? { w: "full" } : { pin: { left: 0, right: 0, bottom: 0 } }) }, [
            // What goes when another tab comes may be higher: not over the bar.
            ui.box({ key: "views", w: "full", ...(cuts.clip ? { clip: true } : {}) }, [
              isSmall && !(folds && high !== undefined) ? null : content(view, data, sessionId, tab),
            ]),
            bar(view, data, sessionId, lit),
            // As high as both: the app tells nothing of a box of which it draws no part,
            // nor a second time of one that is as high as before, so each has its own key.
            isSmall ? null : ruler(view, `tall-${rulers.get("panel") ?? 0}`, "y", (size) => { if (size > BAR) sized("panel", size); }),
          ]),
        ]),
      ],
    );
  };

  ctx.AddSlot({
    id: "catch-up",
    at: "composer.before",
    render: (view, props) => {
      try {
        return drawAll(view, props);
      } catch (error) {
        // Nothing at all would not say why the panel is gone.
        if (!isTold) console.error("workit: the panel cannot be drawn", error);
        isTold = true;
        return ui.row({ key: "broken", w: "full", h: BAR, px: 16, align: "center", fill: ground(), radius: RADIUS, shadow: "raised" }, [
          ui.text(command.broken, { size: 13, lineHeight: 16, color: "text-muted" }),
        ]);
      }
    },
  });
  let isTold = false;
  const drawAll = (view, { sessionId }) => {
    const found = open.Get()[sessionId];
    const data = found && { ...found, tabs: openTabs(found, sessionId) };
    if (sessionId !== shownNow) task.defer(() => visit(sessionId));
    const own = marksOf(sessionId);
    if (Object.keys(own).length > 0 && !visited.has(sessionId)) task.defer(() => check(sessionId));
    else if (Object.values(own).some(isMine) && Composer.IsEmpty()) task.defer(() => check(sessionId));
    // Nothing to show yet: no bar, but for the person who asked.
    const shows = data !== undefined && (data.asked === true || !isEmpty(data));
    if (replying) {
      const now = replying;
      // Its row is not there any more: the app would leave the field without a place, and with the keyboard.
      if (now.sessionId !== sessionId || !shows || small.Get()) task.defer(() => replying === now && closeField());
      else if (!Popover.IsOpen("quote")) {
        if (now.seen) task.defer(() => stopReplying(now));
      } else now.seen = true;
    }
    if (shows && small.Get()) roll(data, sessionId);
    // A panel that goes from under the pointer does not say that it left.
    else if (!shows) halts.pointer = false;
    const theme = themeKey();
    const version = [sessionId, theme, open, small, marks, drafts, batches, changed]
      .map((each) => each?.Version?.() ?? each)
      .concat(Composer.Quotable())
      .join(":");
    return view.Memo("catch-up", version, () => (shows ? panel(view, data, sessionId) : null));
  };
});
