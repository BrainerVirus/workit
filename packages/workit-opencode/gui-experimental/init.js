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
/** What came just now is not asked for again. */
const FRESH = 2;

/** The sign of what runs: its steps a second, each a redraw of the window, and in one round. */
const STEPS = 3;
const ROUND = 6;
/** Pixels of its picture a side, for 16 points. */
const PIXELS = 64;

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
/** So long the tabs are drawn above the light that goes by under them. */
const LIFT = 0.5;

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

/** It waits for an answer of the person: with a button that gives one, or a quote for a reply alone. */
const isAsk = ({ acts = [], quote }) =>
  acts.some(({ main }) => main) || (acts.length === 0 && quote !== undefined);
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
const isEmpty = ({ tabs }) => tabs.every(({ items }) => items.length === 0);
const rowsOf = ({ tabs }) =>
  tabs.flatMap(({ id, roll }) => roll.map(({ text }) => ({ tab: id, text })));
/** The same texts but for their numbers: a time that went on is nothing new. */
const gist = (rows) => rows.map(({ text }) => text.replace(/\d+/gu, "")).join("\n");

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
    const isKnown = (id) => tabs.some(({ items }) => items.some((item) => item.id === id));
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
    return tabs.map((tab) => {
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
    twirl();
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
    twirl();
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

  // The sign of what runs, as the app draws it beside its subagents: a grid of dots
  // that light up one after the other. One picture for all rows, and one timer that
  // changes only its pixels: nothing of the panel is built again. It goes on as long
  // as somebody can see it.
  const Images = ctx.GetService("Images");
  const picture = Images?.CreateSurface?.(PIXELS, PIXELS) ?? null;
  const pixels = new Uint8Array(PIXELS * PIXELS * 4);
  /** When each dot has its turn, in sixteenths of a round, and how it lights up and goes. */
  const TURNS = [0, 7, 14, 5, 12, 3, 10, 1, 8, 15, 6, 13, 4, 11, 2, 9];
  const glow = (part) => 0.25 + 0.75 * Math.max(0, part < 0.4 ? part / 0.4 : 1 - (part - 0.4) / 0.4);
  let beat = 0;
  let beats = null;
  /** The sign was drawn since the last step: a page without it draws none. */
  let seenRun = false;
  const paint = () => {
    let color;
    try {
      color = ctx.GetService("Theme").Resolve("icon-base");
    } catch {
      // No theme to ask: the picture stays as it is.
      return;
    }
    const ink = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
    const dot = PIXELS / 8;
    TURNS.forEach((turn, nth) => {
      const alpha = Math.round(255 * glow((turn / 16 + beat / ROUND) % 1));
      const [left, top] = [nth % 4, Math.floor(nth / 4)].map((at) => dot / 2 + at * 2 * dot);
      for (let y = top; y < top + dot; y += 1)
        for (let x = left; x < left + dot; x += 1) pixels.set([...ink, alpha], (y * PIXELS + x) * 4);
    });
    Images.UpdateRgba(picture, pixels, PIXELS, PIXELS);
  };
  const canTwirl = () => seenRun && !small.Get() && !still() && !halts.hidden && !halts.inactive;
  const twirl = () => {
    if (!picture || beats || !canTwirl()) return;
    beats = task.delay(1 / STEPS, () => {
      beats = null;
      if (!canTwirl()) return;
      beat = (beat + 1) % ROUND;
      paint();
      // It sets the next one itself: asked for in the frame, each step would cost more of them.
      twirl();
      // That frame asks this part what to draw, which says so again.
      seenRun = false;
    });
  };
  let painted;
  /** Each frame says whether a running row is in it, and in which theme. */
  const showsRun = (isShown, theme) => {
    seenRun = isShown;
    if (!isShown || !picture) return;
    if (painted !== theme) {
      painted = theme;
      paint();
    }
    if (!beats && canTwirl()) task.defer(twirl);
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
    const field = replying?.sessionId === sessionId ? replying.item.id : null;
    return (
      // Whatever comes, the row whose field is open stays on the screen.
      (field && tabs.find(({ items }) => items.some(({ id }) => id === field))) ||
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
  /** A disc of 4 points, so much of it, from the top on; `from`: from another place of its round. */
  const disc = (part, from = 0) => {
    if (part >= 1) return { kind: "circle", center: [8, 8], radius: 4 };
    const [first, last] = [from, from + part].map((at) => {
      const angle = 2 * Math.PI * at - Math.PI / 2;
      return `${8 + 4 * Math.cos(angle)} ${8 + 4 * Math.sin(angle)}`;
    });
    return { kind: "path", d: `M8 8L${first}A4 4 0 ${part > 0.5 ? 1 : 0} 1 ${last}Z` };
  };
  const drawnSign = (color, ...fills) =>
    ui.canvas({
      w: 16,
      h: 16,
      shrink: false,
      viewBox: [16, 16],
      shapes: [{ ...RING, stroke: color }, ...fills.map((shape) => ({ ...shape, fill: color }))],
    });
  /** `answer`: what the person did with it, `full` for agreed and `half` for a reply, and how much of that sign is drawn. */
  const signOf = ({ sign }, answer) => {
    if (answer?.kind === "full") return drawnSign("icon-weak", ...(answer.part > 0 ? [disc(answer.part)] : []));
    if (answer?.kind === "half" && answer.part < 1)
      return drawnSign("status-warning", ...(answer.part > 0 ? [disc(answer.part / 2, 0.5)] : []));
    if (answer?.kind === "half" || sign === "work") return drawnSign("status-warning", { kind: "path", d: HALF });
    if (sign === "run")
      return picture
        ? ui.image({ key: "run", image: picture, w: 16, h: 16, shrink: false })
        : ui.icon("run", { size: 16, color: "icon-base" });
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
  /** The signs that change now, by item: a short way to the new one, or back. */
  const fills = {};
  const fill = (key, kind, from, to) => {
    if (still()) return;
    const own = { kind, part: from };
    fills[key] = own;
    frames(
      FILL_UP,
      (part) => {
        if (fills[key] !== own) return false;
        own.part = from + (to - from) * part;
        return true;
      },
      () => {
        if (fills[key] === own) delete fills[key];
      },
    );
  };

  // An item is quoted as a whole, on the app's note card: that takes a comment, and
  // has an id, so the card can be taken out or replaced.
  const Popover = ctx.GetService("Popover");
  const comment = ctx.CreateEditor("");
  // The person's own word that they do not want them: any other end of the field keeps the words.
  comment.KeyPressed.Connect(() => closeField(true));
  const quoteText = ({ quote, text, note }) => quote ?? [text, note].filter(Boolean).join("\n");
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
    const has = ({ items }) => items.some((each) => each.id === item.id);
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
    const { sessionId, item } = own;
    if (isDropped) dropWords(own);
    else keepWords(own);
    replying = null;
    comment.SetText("");
    if (!isReply(marksOf(sessionId)[item.id])) fill(keyOf(sessionId, item.id), "half", 1, 0);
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
    const tab = openTabs(open.Get()[sessionId], sessionId).find(({ items }) => items.some(({ id }) => id === item.id))?.id;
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
    if (!before) fill(keyOf(sessionId, item.id), "half", 0, 1);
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
    if (main) fill(keyOf(sessionId, item.id), "full", 0, 1);
    changed.Fire();
    Composer.Focus();
  };
  const takeBack = (sessionId, item) => {
    const before = marksOf(sessionId)[item.id];
    if (!takeOut(sessionId, item)) return;
    release(sessionId, [item.id]);
    if (before?.main || isReply(before)) fill(keyOf(sessionId, item.id), before.main ? "full" : "half", 1, 0);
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
  const actRow = (nodes, more) =>
    nodes.some(Boolean)
      ? ui.row({ gap: 4, my: -4, shrink: false, align: "center", ...more }, nodes.filter(Boolean))
      : null;
  /** The names of an item's buttons, the main one first; what is not an answer has its reply as a sign. */
  const namesOf = (item, words) => [...(item.acts ?? []).map(({ label }) => label), ...(isAsk(item) ? [words.reply] : [])];
  /** Every name that the last button of a row in this tab can have, and the one before it: as wide as the widest, so nothing moves when one takes the place of another. */
  const columnsOf = ({ items }, words) => {
    const all = items.map((item) => namesOf(item, words));
    return {
      main: [...new Set([words.edit, ...all.flatMap((names) => names.at(-2) ?? [])])],
      last: [...new Set([words.takeBack, ...all.flatMap((names) => names.at(-1) ?? [])])],
    };
  };
  const NAME = { size: 13, weight: "medium", noWrap: true, px: 9, color: "text-chrome" };
  /** A button in its column, or the free place of one. */
  const cell = (key, names, button, isHeld) =>
    ui.box({ key: `cell-${key}`, h: 24, shrink: false, radius: 6, ...(isHeld ? { fill: "surface-press" } : {}) }, [
      ui.col({ h: 24, clip: true, opacity: 0, role: "none" }, names.map((name) => ui.text(name, NAME))),
      button && ui.box({ pin: { left: 0, right: 0, top: 0, bottom: 0 } }, [ui.button({ size: "small", w: "full", ...button })]),
    ].filter(Boolean));
  /**
   * One look for all rows: the main button is raised, the next one plain, and what
   * takes something back is plain also when it stands alone. One that is held shows its ground.
   */
  const lookOf = (isMain, isHeld) => ({ ...(isMain && !isHeld ? {} : { variant: "ghost" }), pressed: isHeld });
  const actsOf = (view, item, data, sessionId, mark, columns) => {
    const { words } = data;
    const copy = copyOf(view, item, words);
    // Without its id only the person can take a card out, and what was sent is sent.
    if (mark && !cards[keyOf(sessionId, item.id)]) return actRow([copy]);
    const key = `reply-${item.id}`;
    const isOpen = isReplying(sessionId, item.id);
    const onPress = view.Handler(() => startReply(sessionId, item, words));
    /** Where the sign for a reply stands on a row that is no question. */
    const sign = isAsk(item) ? null : ui.box({ key: "sign", w: 24, h: 24, shrink: false });
    if (mark)
      return actRow([
        copy,
        cell("main", columns.main, isReply(mark) && { key, text: words.edit, ...lookOf(true, isOpen), onPress }, isOpen),
        cell("last", columns.last, {
          key: "back",
          text: words.takeBack,
          ...lookOf(false, false),
          onPress: view.Handler(() => takeBack(sessionId, item)),
        }),
        sign,
      ]);
    if (!Composer.Quotable() || item.quiet) return actRow([copy]);
    const buttons = (item.acts ?? []).map((act, nth) => ({
      key: `act-${nth}-${item.id}`,
      text: act.label,
      ...lookOf(nth === 0 && act.undo !== true, false),
      onPress: view.Handler(() => give(sessionId, item, act, words)),
    }));
    // What waits for the person shows its buttons, the rest under the pointer.
    const always = isAsk(item);
    if (always) buttons.push({ key, text: words.reply, ...lookOf(buttons.length === 0, isOpen), onPress });
    const cells = buttons.map((button, nth) => {
      const place = ["last", "main"][buttons.length - 1 - nth];
      return cell(place ?? button.key, columns[place] ?? [button.text], button, button.key === key && isOpen);
    });
    const ofSign = always
      ? null
      : ui.box({ key: "sign", radius: 6, ...(isOpen ? { fill: "surface-press" } : {}) }, [
          ui.iconButton({ key, icon: "comment", size: "small", label: words.reply, help: words.reply, pressed: isOpen, onPress }),
        ]);
    return actRow([copy, ...cells, ofSign], always || isOpen ? {} : { revealOnHover: true });
  };

  const WORDS_OF = { size: 13, lineHeight: 16, wrap: true, selectable: true };
  /** What has places to break at is not selected, or they would be copied too: a button copies it clean. */
  const inks = (text) => (breakable(text) === text ? WORDS_OF : { ...WORDS_OF, selectable: false });
  const copyOf = (view, item, words) =>
    [item.text, item.note].some((text) => text && breakable(text) !== text)
      ? ui.iconButton({
          key: `copy-${item.id}`,
          icon: "copy",
          size: "small",
          label: words.copy,
          help: words.copy,
          revealOnHover: true,
          onPress: view.Handler(() =>
            ctx.GetService("System").CopyText([item.text, item.note].filter(Boolean).join("\n"))),
        })
      : null;
  const itemRow = (view, item, data, sessionId, columns) => {
    const mark = marksOf(sessionId)[item.id];
    const key = keyOf(sessionId, item.id);
    const { words } = data;
    const place =
      mark && !mark.sent && !cards[key] && (isMine(mark) || holders(mark).length === 0 ? words.held : words.elsewhere);
    const isOpen = isReplying(sessionId, item.id);
    /** The person's own words, in place of the recommendation. */
    const own = isReply(mark) && (mark.say ? `${words.yours}: ${mark.say.replace(/\s+/gu, " ")}` : mark.sent ? words.yours : !place && words.quoted);
    const waits = mark && !mark.sent && queued(sessionId, item.id) && words.waiting;
    const note = place || waits
      ? [item.settled && item.note, place, waits].filter(Boolean).join(". ")
      : own && !item.settled
        ? undefined
        : item.note;
    const over = item.struck === true || mark?.main === true;
    const link = linkOf(item, data);
    const answer =
      fills[key] ?? (mark?.main ? { kind: "full", part: 1 } : isReply(mark) || isOpen ? { kind: "half", part: 1 } : undefined);
    // Struck through or not again, the one goes while the other comes, in the same
    // place; any other time the words are there at once.
    const turns = { w: "full", enter: fills[key]?.kind === "full" ? "fade spring:0.28" : "none", exit: still() ? "none" : "fade spring:0.28" };
    return ui.row(
      {
        key: `item-${item.id}`,
        role: "listitem",
        w: "full",
        gap: 10,
        px: 8,
        py: 7,
        radius: 6,
        // A press on the row does nothing, so it does not light up under the pointer.
        ...(isOpen ? { fill: "surface-hover" } : {}),
        hoverGroup: true,
      },
      [
        signOf(item, answer),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [
          ui.box({ key: "words", w: "full" }, [
            over
              ? ui.rich([{ text: breakable(item.text), strike: true }], {
                  ...inks(item.text),
                  ...turns,
                  key: "over",
                  color: "text-faint",
                })
              : ui.text(breakable(item.text), {
                  ...inks(item.text),
                  ...turns,
                  key: "text",
                  color: item.quiet ? "text-muted" : "text-chrome",
                }),
          ]),
          own ? ui.text(own, { key: "own", size: 13, lineHeight: 16, color: "text-muted", truncate: true, w: "full" }) : null,
          note
            ? ui.text(breakable(note), { ...inks(note), color: over ? "text-faint" : "text-muted" })
            : null,
        ]),
        actsOf(view, item, data, sessionId, mark, columns),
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
    const upTo = replying?.sessionId === sessionId ? tab.items.findIndex(({ id }) => id === replying.item.id) + 1 : 0;
    const items = cut ? tab.items.slice(0, Math.max(tab.first, upTo)) : tab.items;
    const columns = columnsOf(tab, data.words);
    return ui.box(
      {
        key: `view-${tab.id}`,
        w: "full",
        // Left out, the app takes a fade of its own, with reduced motion too.
        ...(still()
          ? { enter: "none", exit: "none" }
          : {
              // Readable from its first frame, and never through an empty one: no fade.
              enter: `${way > 0 ? "slide-left" : "slide-right"} spring:0.14`,
              exit: "none",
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
              ? ui.row({ w: "full", gap: 10, px: 8, py: 7 }, [
                  signOf({ sign: "done" }),
                  ui.text(tab.none, { size: 13, lineHeight: 16, color: "text-muted" }),
                ])
              : ui.frame(
                  // One stop of the Tab key; the arrows go from one button to the next.
                  { role: "list", label: tab.name, w: "full", focusGroup: true },
                  items.map((item) => itemRow(view, item, data, sessionId, columns)),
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
  // What is raised is drawn apart, and every frame of the window pays for it, also
  // those of a caret that blinks: so only while the light moves. The app draws
  // what is `matched` over the words until its spring has settled, which on a slow machine
  // is long after. So before the tabs are lowered the light is drawn once as another one,
  // which no transition holds; from there the next one starts.
  let lightAt;
  let lifted = false;
  let held = false;
  let lower = null;
  const lift = () => {
    if (lower) task.cancel(lower);
    lower = task.delay(LIFT, async () => {
      const own = lower;
      held = false;
      changed.Fire();
      await task.wait();
      // It moves again already.
      if (lower !== own) return;
      lower = null;
      lifted = false;
      changed.Fire();
    });
  };
  /**
   * The tabs, with a light that goes to the one that is shown. The app draws what
   * moves so over all that came before it: so the light lies in a row of its
   * own, as wide by the same words, unseen, and the tabs come after it.
   */
  const tabBar = (view, data, sessionId, lit) => {
    const glides = !still() && !narrow() && !(small.Get() && calm());
    if (lit !== lightAt) {
      if (glides && lightAt !== undefined) {
        lifted = true;
        held = true;
        task.defer(lift);
      }
      lightAt = lit;
    }
    // Lowered or in the transition; between the two it is the one that nothing holds.
    const joins = glides && (held || !lifted);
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
              key: joins ? "light" : "still",
              pin: { left: 0, right: 0, top: 0, bottom: 0 },
              radius: 6,
              fill: isDark() ? "surface-2" : "surface-1",
              ...(isDark() ? {} : { border: "border-weak" }),
              ...(joins
                ? { matched: "workit-light", enter: held ? `spring:${LIGHT}` : "none", exit: `spring:${LIGHT}` }
                : { enter: "none", exit: "none" }),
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
                ...(still() ? {} : { enter: "slide-up spring:0.2" }),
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
          { key: "over", direction: "row", focusGroup: true, raise: lifted, pin: { left: 0, top: 0 } },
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
  const pauseButton = (view, words) =>
    drawnButton(
      "pause",
      halts.person ? words.resume : words.pause,
      (halts.person ? RESUME : PAUSE).map((shape) => ({ ...shape, fill: "icon-weak" })),
      view.Handler(() => {
        line = { ...line, rounds: 0 };
        halt("person", !halts.person);
      }),
    );

  const bar = (view, data, sessionId, lit) => {
    const isSmall = small.Get();
    const { words } = data;
    // The arrow turns while the panel moves.
    const turned = moving?.turns ? moving.part : 1;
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
      drawnButton(
        "size",
        isSmall ? words.open : words.small,
        arrow(isSmall ? turned : 1 - turned),
        view.Handler(() => {
          if (!small.Get()) return fold();
          unfold(sessionId, rolls() ? line.rows[line.at].tab : undefined);
          look(sessionId);
        }),
      ),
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
        onHover: view.Handler(({ entered }) => {
          if (entered) tidy();
          halt("pointer", entered === true);
        }),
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
    showsRun(shows && !small.Get() && tabOf(data, sessionId).items.some(({ sign }) => sign === "run"), theme);
    const version = [sessionId, theme, open, small, marks, drafts, batches, changed]
      .map((each) => each?.Version?.() ?? each)
      .concat(Composer.Quotable())
      .join(":");
    return view.Memo("catch-up", version, () => (shows ? panel(view, data, sessionId) : null));
  };
});
