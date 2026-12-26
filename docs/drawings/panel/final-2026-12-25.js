const $ = (id) => document.getElementById(id), root = document.documentElement;
let slow = 1;
const calm = matchMedia("(prefers-reduced-motion: reduce)");

// ---- Springs: `response` is how long it takes, `damping` 1 means no overshoot. ----
const spring = (response, damping) => {
  const w = (2 * Math.PI) / response, wd = w * Math.sqrt(Math.max(0, 1 - damping ** 2));
  const x = (t) => damping >= 1 ? 1 - Math.exp(-w * t) * (1 + w * t) : 1 - Math.exp(-damping * w * t) * (Math.cos(wd * t) + ((damping * w) / wd) * Math.sin(wd * t));
  let end = 3; while (end > 0.05 && Math.abs(1 - x(end)) < 0.002) end -= 0.01;
  const steps = Array.from({ length: 41 }, (_, i) => (i === 40 ? 1 : x((end * i) / 40)).toFixed(4));
  return { duration: end * 1000, easing: `linear(${steps.join(",")})` };
};
const SMOOTH = spring(0.42, 1), SNAPPY = spring(0.34, 0.86), ROLL = spring(0.55, 0.78), LEAD = spring(0.26, 0.92), TRAIL = spring(0.44, 0.94);
const FADE = { duration: 180, easing: "ease-out" }, QUICK = { duration: 130, easing: "ease-out" }, OUT = { duration: 80, easing: "ease-out" };
const play = (el, frames, how, more = {}) => {
  if (calm.matches) frames = frames.map(({ opacity }) => (opacity === undefined ? {} : { opacity }));
  return el.animate(frames, { fill: "backwards", ...how, ...more, duration: how.duration * slow, delay: (more.delay ?? 0) * slow });
};
const leave = (el, frames, how) => { const a = play(el, frames, how, { fill: "forwards" }); a.finished.then(() => el.remove(), () => el.remove()); };

// ---- Signs and data ----
const fill = (g) => { for (let i = 0; i < 16; i++) { const d = document.createElement("i"); d.style.animationDelay = `${((i * 7) % 16) * -0.1}s`; g.append(d); } };
document.querySelectorAll(".grid").forEach(fill);
const ring = '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1"/>';
const svg = (color, inner) => `<svg width="16" height="16" style="color:var(${color})">${ring}${inner}</svg>`;
const SIGN = {
  open: svg("--icon-faint", ""), agreed: svg("--icon", '<circle class="disc" cx="8" cy="8" r="2"/>'),
  work: svg("--v2-state-fg-warning", '<path d="M8 4a4 4 0 0 1 0 8z" fill="currentColor"/>'), done: svg("--icon", '<circle cx="8" cy="8" r="4" fill="currentColor"/>'),
  bad: svg("--v2-state-fg-danger", '<path d="M8 5v3.6m0 1.4v1" stroke="currentColor" stroke-width="1.2"/>'), run: '<span class="grid"></span>',
};
let nth = 0;
const item = (sign, text, more = {}) => ({ id: `i${nth++}`, sign, text, ...more });
const ask = (text, sub) => item("open", text, { sub, ask: true, advice: sub });
const lists = {
  needs: [ask("Release 2.4.0 once the installer fix is in?", "Yes, today."), ask("Which color for the chart: blue or green? The green one is the color of the brand, the blue one is easier to tell apart for people who do not see red and green well", "Blue, it reads well in light and dark, and the brand color stays in the title and in the buttons, so nobody misses it.")],
  asked: [item("work", "Quote a point with a comment", { meta: "In review", pr: "#214" }), item("open", "Export the report as a table", { meta: "Not started" }), item("done", "A small form of the panel", { pr: "2.3.0", struck: true })],
  now: [item("run", "Installer: tests", { meta: "12 min" }), item("run", "Review of the chart", { meta: "4 min", pr: "#212" }), item("run", "Look for the cause of the slow start on computers with a very large project folder, compare it with the last release, and write down which of the three known reasons it is: the search index, the file watcher or the list of open sessions. Then propose the smallest change that repairs it", { meta: "9 min" }), item("bad", "Import of old files", { sub: "The review found a problem, nobody works on it yet.", pr: "#211" })],
  news: [item("done", "The last day counts in the totals", { pr: "#208" }), item("done", "A second run repairs the first", { pr: "#209" })],
};
const NONE = { needs: ["Nothing needs you", "5 probably answered"], now: ["Nothing is running", ""], news: ["Nothing new", ""], asked: ["Nothing asked for", ""] };
const waits = () => lists.needs.filter((n) => !n.state).length;
const tabs = [
  { id: "needs", name: "Needs you", count: () => waits() || "" }, { id: "asked", name: "Your requests", count: () => "1/3" },
  { id: "now", name: "Now", count: () => lists.now.length || "" }, { id: "news", name: "What’s new", count: () => lists.news.length || "" },
];
const rowsOf = (id) => lists[id].length ? lists[id] : [{ id: `none-${id}`, sign: "done", text: NONE[id][0], sub: NONE[id][1] || undefined }];

// ---- Rows ----
const actsOf = (it) => !it.ask || it.state === "sent" ? "" : it.state === "agreed" ? '<button class="btn" data-do="back">Take back</button>'
  : it.state === "replied" ? '<button class="btn" data-do="back">Take back</button>' : '<button class="btn main" data-do="agree">Agree</button><button class="btn" data-do="reply">Reply</button>';
const signOf = (it) => it.state === "agreed" ? "agreed" : it.state ? "work" : it.sign;
const make = (it) => {
  const el = document.createElement("div"); el.className = "row"; el.dataset.id = it.id;
  el.innerHTML = `<span class="sign">${SIGN[signOf(it)]}</span><div class="words"><span class="strike"${it.struck ? ' style="background-size:100% 1px"' : ""}>${it.text}</span>${it.sub === undefined ? "" : `<span class="sub"><span>${it.sub}</span></span>`}</div>`
    + (it.ask ? `<div class="acts">${actsOf(it)}</div>` : it.meta || it.pr ? `<div class="side">${it.meta ? `<span>${it.meta}</span>` : ""}${it.pr ? `<a class="pr">${it.pr}</a>` : ""}</div>` : "");
  if (it.struck) el.querySelector(".words").style.color = "var(--faint)";
  if (it.sign === "run") { el.classList.add("opens"); el.tabIndex = 0; el.role = "button"; el.ariaLabel = `Open the chat: ${it.text}`; el.querySelector(".side").insertAdjacentHTML("beforeend", '<svg class="go" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="m6.5 4.5 3.5 3.5-3.5 3.5"/></svg>'); }
  el.querySelectorAll(".grid").forEach(fill); el.shown = it.state ?? ""; return el;
};
/** A row whose state changed: sign, line and buttons each go over into the new one, in place. */
const turn = (el, it) => {
  const state = it.state ?? ""; if (el.shown === state) return; const was = el.shown; el.shown = state;
  const box = el.querySelector(".sign"), old = box.lastElementChild; box.insertAdjacentHTML("beforeend", SIGN[signOf(it)]); const now = box.lastElementChild;
  leave(old, [{ opacity: 1 }, { opacity: 0 }], FADE);
  if (state === "agreed") { const d = now.querySelector(".disc"); d.style.strokeDashoffset = 0; play(d, [{ strokeDashoffset: 12.6 }, { strokeDashoffset: 0 }], { duration: 320, easing: "cubic-bezier(.4,0,.2,1)" }); play(now, [{ transform: "scale(1)" }, { transform: "scale(1.16)", offset: 0.45 }, { transform: "scale(1)" }], SNAPPY, { delay: 240 }); }
  else play(now, [{ opacity: 0, transform: "scale(.7)" }, { opacity: 1, transform: "none" }], SNAPPY);
  const strike = el.querySelector(".strike"), full = state === "agreed" ? "100% 1px" : "0 1px";
  play(strike, [{ backgroundSize: was === "agreed" ? "100% 1px" : "0 1px" }, { backgroundSize: full }], { duration: 300, easing: "cubic-bezier(.4,0,.2,1)" }, { delay: state === "agreed" ? 110 : 0 }); strike.style.backgroundSize = full;
  el.classList.toggle("is-agreed", state === "agreed");
  const sub = el.querySelector(".sub"), text = it.state === "replied" || it.state === "sent" ? `Your reply: ${it.reply}` : it.advice;
  if (sub.lastElementChild.textContent !== text) swap(sub, text, 0, 8);
  const acts = el.querySelector(".acts"); acts.innerHTML = actsOf(it); [...acts.children].forEach((b, i) => play(b, [{ opacity: 0, transform: "translateX(6px)" }, { opacity: 1, transform: "none" }], SMOOTH, { delay: 40 * i }));
};
/** One text goes, the next comes: up or down in the same place, sideways to another one. */
const swap = (box, text, x, y) => {
  const old = box.querySelector("span:not(.gone)");
  if (old) { old.classList.add("gone"); const at = getComputedStyle(old).transform; const m = at === "none" ? 0 : new DOMMatrix(at).m41; leave(old, [{ opacity: 1, transform: `translate(${m}px,0)` }, { opacity: 0, transform: `translate(${m - x}px,${-y}px)` }], OUT); }
  const el = document.createElement("span"); el.textContent = text; box.append(el);
  play(el, [{ opacity: 0, transform: `translate(${x}px,${y}px)` }, { opacity: 1, transform: "none" }], SNAPPY, { delay: old ? 50 : 0 });
  return el;
};

// ---- The panel ----
let loaded = false, chat = null, at = 0, small = false, paused = false, view = null;
const fromFoot = (el) => $("views").getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
const height = (first) => {
  const to = small ? 40 : Math.min(264, view.scrollHeight) + 40, slot = $("slot"), from = slot.getBoundingClientRect().height;
  slot.getAnimations().forEach((a) => a.cancel()); slot.style.height = `${to}px`;
  if (!first && Math.abs(from - to) > 0.5) play(slot, [{ height: `${from}px` }, { height: `${to}px` }], SMOOTH);
};
/** The light: its front edge runs ahead and the back one follows, so it stretches on the way. */
const light = (first) => {
  const lit = $("lit"), e = tabs[at].el, W = $("tabs").offsetWidth, cs = getComputedStyle(lit), from = { left: cs.left, right: cs.right };
  const left = `${e.offsetLeft}px`, right = `${W - e.offsetLeft - e.offsetWidth}px`, ahead = parseFloat(left) > parseFloat(from.left);
  lit.getAnimations().forEach((a) => a.cancel()); Object.assign(lit.style, { left, right });
  if (first || from.left === left) return;
  play(lit, [{ left: from.left }, { left }], ahead ? TRAIL : LEAD); play(lit, [{ right: from.right }, { right }], ahead ? LEAD : TRAIL);
};
const counts = () => tabs.forEach(({ el, count }) => {
  const box = el.querySelector(".num"), v = String(count()), old = box.querySelector("span:not(.gone)"); if ((old?.textContent ?? "") === v) return;
  const up = parseFloat(v || 0) >= parseFloat(old?.textContent || 0) ? 1 : -1, wide = box.offsetWidth;
  if (old) { old.classList.add("gone"); leave(old, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateY(${-16 * up}px)` }], ROLL); }
  if (v) { const s = document.createElement("span"); s.textContent = v; box.append(s);
    if (loaded) { play(s, [{ transform: `translateY(${16 * up}px)` }, { transform: "none" }], ROLL); play(s, [{ opacity: 0 }, { opacity: 1 }], FADE); play(s, [{ color: "var(--text)" }, { color: "var(--text)", offset: 0.45 }, { color: "var(--faint)" }], { duration: 1400, easing: "ease-out" }); } }
  if (loaded && wide !== box.offsetWidth) play(box, [{ width: `${wide}px` }, { width: `${box.offsetWidth}px` }], SMOOTH);
});
const show = (i, first) => {
  if (i === at && !first) return; const way = i > at ? 1 : -1; at = i;
  tabs.forEach(({ el }, k) => { el.ariaSelected = String(k === i); el.tabIndex = k === i ? 0 : -1; });
  const old = view; view = document.createElement("div"); view.className = "view"; view.append(...rowsOf(tabs[i].id).map(make)); $("views").append(view); cuts();
  if (!first && !small) {
    // No crossfade: two texts on one spot are unreadable, and a gap between them blinks. The new one is readable from its first frame.
    old.remove();
    [...view.children].forEach((r, k) => { play(r, [{ transform: `translateX(${18 * way}px)` }, { transform: "none" }], SMOOTH, { delay: 14 * k }); play(r, [{ opacity: 0.6 }, { opacity: 1 }], FADE); });
  } else old?.remove();
  light(first); height(first);
};
/** The list as it is now: who stays glides to the new place, who comes grows in with a soft glow, who goes fades where it was. */
/** Closed at first, one line each; only a row with more to read gets the button, at the end of its line. */
const cuts = () => { for (const el of view.children) { if (el.matches(".whole")) continue; el.querySelector(".all")?.remove(); el.classList.remove("more");
  const over = [el.querySelector(".strike"), el.querySelector(".sub")].some((t) => t && t.scrollWidth > t.clientWidth + 1); if (!over) continue;
  const b = document.createElement("button"); b.className = "all"; b.textContent = "Show more"; b.ariaExpanded = "false"; el.classList.add("more"); el.querySelector(".words").append(b); } };
const unfold = (el) => {
  const was = new Map([...view.children].map((r) => [r, fromFoot(r)])), tall = el.offsetHeight, open = el.classList.toggle("whole"), b = el.querySelector(".all"); b.textContent = open ? "Show less" : "Show more"; b.ariaExpanded = String(open);
  height();
  // Its upper edge stays with the rows above, and the new lines come out from under its lower one.
  const more = el.offsetHeight - tall; play(el, [{ transform: `translateY(${more}px)`, clipPath: `inset(0 0 ${Math.max(0, more)}px 0)` }, { transform: "none", clipPath: "inset(0 0 0 0)" }], SMOOTH);
  for (const [r, y] of was) { if (r === el) continue; const dy = fromFoot(r) - y; if (Math.abs(dy) > 0.5) play(r, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], SMOOTH); }
};
/** The helper's own chat, as the app shows it; Back returns to where the person was. */
const MAIN = document.querySelector(".talk").innerHTML;
const openChat = (it) => {
  chat = it; const talk = document.querySelector(".talk"); talk.innerHTML = it ? `<div class="me"></div><div>The first run is through, I compare the numbers now.</div><button class="back">‹ Back to the main chat</button>` : MAIN;
  if (it) { talk.querySelector(".me").textContent = it.text; talk.querySelector(".back").onclick = () => openChat(null); }
  [...talk.children].forEach((c, k) => { play(c, [{ transform: `translateX(${it ? 24 : -24}px)` }, { transform: "none" }], SMOOTH, { delay: 14 * k }); play(c, [{ opacity: 0.5 }, { opacity: 1 }], FADE); });
};
const sync = () => {
  counts(); light();
  const want = rowsOf(tabs[at].id), have = new Map([...view.children].map((el) => [el.dataset.id, el])), was = new Map([...have].map(([id, el]) => [id, fromFoot(el)]));
  for (const [id, el] of have) if (!want.some((it) => it.id === id)) {
    el.className = "row ghost"; el.style.bottom = `${was.get(id)}px`; $("views").append(el); have.delete(id);
    leave(el, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.97)" }], FADE);
  }
  want.forEach((it, i) => { let el = have.get(it.id); if (!el) { el = make(it); el.isNew = true; } else turn(el, it); if (view.children[i] !== el) view.insertBefore(el, view.children[i] ?? null); });
  cuts(); height();
  if (small) return;
  for (const el of view.children) {
    if (el.isNew) { el.isNew = false; play(el, [{ transform: "translateY(10px) scale(.98)" }, { transform: "none" }], SNAPPY, { delay: 70 }); play(el, [{ opacity: 0 }, { opacity: 1 }], FADE, { delay: 70 });
      const glow = document.createElement("span"); glow.className = "fresh"; el.prepend(glow); leave(glow, [{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.5 }, { opacity: 0 }], { duration: 1500, easing: "ease-in-out" }); continue; }
    const dy = fromFoot(el) - (was.get(el.dataset.id) ?? fromFoot(el)); if (Math.abs(dy) > 0.5) play(el, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], SMOOTH);
  }
};

// ---- Small: the bar tells everything in turn ----
let next, last = null;
const lines = () => tabs.flatMap(({ id }, tab) => id === "asked" ? [{ id, tab, text: "One in review, one not started" }] : lists[id].filter((n) => !n.state).map((n) => ({ id: n.id, tab, text: n.meta ? `${n.text}, ${n.meta}` : n.text })));
const tell = (line) => {
  clearTimeout(next); if (!line) { $("roll").textContent = ""; return; }
  const same = last && last.tab === line.tab, way = last && line.tab < last.tab ? -1 : 1, box = $("roll"); last = line;
  const el = swap(box, line.text, same ? 0 : 30 * way, same ? 14 : 0); show(line.tab);
  const over = Math.max(0, el.offsetWidth + 30 - box.clientWidth);
  if (over) play(el, [{ transform: "none" }, { transform: `translateX(${-over}px)` }], { duration: over * 26, easing: "ease-in-out" }, { delay: 1500, fill: "forwards" });
  const on = () => { if (!small) return; if (paused || $("wk").matches(":hover")) { next = setTimeout(on, 500); return; } const all = lines(), i = all.findIndex(({ id }) => id === last.id); tell(all[(i + 1) % all.length]); };
  next = setTimeout(on, (3800 + (over ? over * 26 + 1200 : 0)) * slow);
};
const set = (s) => {
  small = s; $("wk").classList.toggle("small", s); clearTimeout(next); last = null; $("roll").textContent = "";
  play($("min").firstElementChild, [{ transform: `rotate(${s ? 0 : 180}deg)` }, { transform: `rotate(${s ? 180 : 0}deg)` }], SNAPPY);
  if (s) tell(lines()[0]); else { const i = at; at = -1; show(i, true); [...view.children].forEach((r, k, a) => play(r, [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }], SMOOTH, { delay: 22 * (a.length - 1 - k) })); }
  height(); labs();
};
/** Something came: the list takes it in, and the small bar tells it at once. */
const came = (tab, id) => { sync(); if (small) { const line = lines().find((l) => l.id === id); if (line) tell(line); const e = tabs[tab].el; play(e, [{ transform: "scale(1)" }, { transform: "scale(1.05)", offset: 0.35 }, { transform: "scale(1)" }], SMOOTH); } };

// ---- What the person does ----
const card = (it) => { const c = document.createElement("div"); c.className = "card"; c.style.animation = "none"; c.dataset.for = it.id; c.innerHTML = `<b>${it.text}</b><small><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">${it.state === "agreed" ? '<path d="m3 7.5 2.6 2.6L11 4.5"/>' : '<path d="M5.5 3.5 2.5 6.5l3 3M2.5 6.5h5.8a3 3 0 0 1 3 3v1.3"/>'}</svg>${it.state === "agreed" ? "Agreed" : `Your reply: ${it.reply}`} · Workit</small>`; $("cards").append(c); play(c, [{ opacity: 0, transform: "translateY(-14px) scale(.94)" }, { opacity: 1, transform: "none" }], SNAPPY); };
const drop = (id) => $("cards").querySelectorAll(`[data-for=${id}]`).forEach((c) => c.remove());
$("views").onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches(".opens")) { e.preventDefault(); e.target.click(); } };
$("views").onclick = (e) => {
  const row = e.target.closest(".row"); if (e.target.closest(".all")) return unfold(row); if (e.target.closest(".pr")) return;
  if (row?.matches(".opens")) return openChat(lists.now.find((n) => n.id === row.dataset.id));
  const what = e.target.closest("[data-do]")?.dataset.do, it = what && lists.needs.find((n) => n.id === e.target.closest(".row").dataset.id); if (!it) return;
  drop(it.id); it.state = what === "back" ? undefined : what === "agree" ? "agreed" : "replied"; it.reply = "green, please"; if (it.state) card(it); sync();
};
$("send").onclick = () => {
  $("cards").textContent = ""; lists.needs = lists.needs.filter((n) => n.state !== "agreed"); const mine = lists.needs.filter((n) => n.state === "replied"); mine.forEach((n) => { n.state = "sent"; }); sync();
  if (mine.length) setTimeout(() => { lists.needs = lists.needs.filter((n) => n.state !== "sent"); sync(); }, 2600 * slow);
};
const MORE = [["Should the export keep the old column names?", "Yes, other tools read them."], ["Delete the test data from last week?", "No, keep it until Monday."], ["Send the summary to the team today?", "Yes, after the release."]], WORK = ["Export: tests on Windows", "Pictures for the guide", "Second look at the import"];
let q = 0, w = 0;
const DO = {
  "A question comes in": () => { const [t, a] = MORE[q++ % MORE.length], it = ask(t, a); lists.needs.unshift(it); came(0, it.id); },
  "A helper starts": () => { const it = item("run", WORK[w++ % WORK.length], { meta: "now" }); lists.now.unshift(it); $("agentsText").textContent = `${lists.now.filter((n) => n.sign === "run").length} subagents`; came(2, it.id); },
  "A helper finishes": () => { const i = lists.now.findLastIndex((n) => n.sign === "run"); if (i < 0) return; const [it] = lists.now.splice(i, 1), done = item("done", it.text, { pr: it.pr ?? "#216" }); lists.news.unshift(done); $("agentsText").textContent = `${lists.now.filter((n) => n.sign === "run").length} subagents`; came(3, done.id); },
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms * slow));
const tour = async () => {
  if (small) set(false); show(0); await wait(900); DO["A question comes in"](); await wait(1900); show(2); await wait(1300); $("views").querySelector(".all")?.click(); await wait(2200); $("views").querySelector(".all")?.click(); await wait(1100); $("views").querySelector(".opens").click(); await wait(2200); openChat(null); await wait(900); DO["A helper starts"](); await wait(1700); DO["A helper finishes"](); await wait(1500); show(3); await wait(1500);
  show(0); await wait(1000); $("views").querySelector("[data-do=agree]")?.click(); await wait(1300); $("views").querySelector("[data-do=reply]")?.click(); await wait(1700); $("send").click(); await wait(3600); set(true); await wait(5200); DO["A question comes in"](); await wait(9000); set(false);
};
const labs = () => {
  const button = (box, text, on, f, cls = "") => { const x = document.createElement("button"); x.textContent = text; x.className = cls; if (on !== null) x.ariaPressed = String(on); x.onclick = () => { f(); labs(); }; box.append(x); };
  const a = $("lab1"), b = $("lab2"); a.innerHTML = "<b>Try it:</b>"; b.innerHTML = "";
  button(a, "▶ Show me everything", null, () => void tour(), "do"); for (const [name, f] of Object.entries(DO)) button(a, name, null, f, "do");
  a.append(document.createElement("i")); button(a, "Slow motion", slow > 1, () => { slow = slow > 1 ? 1 : 4; root.style.setProperty("--t", slow); });
  for (const [id, n] of [["oc-2", "OpenCode"], ["catppuccin", "Catppuccin"], ["gruvbox", "Gruvbox"], ["tokyonight", "Tokyo Night"], ["rosepine", "Rosé Pine"], ["github", "GitHub"]]) button(b, n, root.dataset.theme === id, () => { root.dataset.theme = id; });
  b.append(document.createElement("i")); for (const m of ["dark", "light"]) button(b, m[0].toUpperCase() + m.slice(1), root.dataset.mode === m, () => { root.dataset.mode = m; });
};
const pauseIcon = () => { $("pause").innerHTML = paused ? '<svg width="16" height="16"><path d="M6 4.5v7L11.5 8z" fill="currentColor"/></svg>' : '<svg width="16" height="16" stroke="currentColor" stroke-width="1.6"><path d="M6.2 5v6m3.6-6v6"/></svg>'; };
$("pause").onclick = () => { paused = !paused; pauseIcon(); }; $("min").onclick = () => set(!small); $("roll").onclick = () => set(false);
$("wk").addEventListener("keydown", (e) => { if (e.key === "Escape" && !small) set(true); });
tabs.forEach((t, i) => { const b = document.createElement("button"); b.className = "tab"; b.role = "tab"; b.innerHTML = `${t.name}<span class="num"></span>`; b.onclick = () => { show(i); if (small) set(false); }; t.el = b; $("tabs").append(b); });
const query = new URLSearchParams(location.search); for (const k of ["theme", "mode"]) if (query.has(k)) root.dataset[k] = query.get(k);
if (query.has("slow")) { slow = Number(query.get("slow")); root.style.setProperty("--t", slow); }
$("agentsText").textContent = `${lists.now.filter((n) => n.sign === "run").length} subagents`; pauseIcon(); counts(); loaded = true; at = -1; show(0, true); labs();
document.fonts.ready.then(() => { light(true); height(true); if (query.has("small")) set(true); if (query.has("tour")) void tour(); }); addEventListener("resize", () => { light(true); height(true); });
