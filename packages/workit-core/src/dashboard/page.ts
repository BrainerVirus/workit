// The one page `workit dashboard` serves (#1057 step 10). It ships inside the
// bundle as strings: no CDN, no asset file to resolve at run time. The script
// reads the token from its own URL, fetches /api/* with it as a bearer
// header and writes every value with textContent, never as HTML. Session
// strings arrive HTML-escaped (dashboard/text.ts): `plain` decodes them in an
// inert DOMParser document before they become textContent. The settings form
// POSTs with the x-workit-dashboard header the server requires of a write.

export const STYLE = `
:root { color-scheme: light dark; --line: #8884; --muted: #888; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 60rem; padding: 0 1rem; }
h1 { font-size: 1.3rem; margin: 0 0 1rem; }
form { display: flex; gap: 0.75rem; align-items: end; flex-wrap: wrap; margin-bottom: 1rem; }
label { display: grid; font-size: 0.85rem; color: var(--muted); }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; }
#rows th, #detail th { width: 16rem; }
h2 { font-size: 1.1rem; margin: 2rem 0 0.75rem; }
#sessions tr { cursor: pointer; }
#sessions td { font-size: 0.85rem; word-break: break-all; }
fieldset { border: 1px solid var(--line); display: flex; gap: 1rem; }
#status { color: var(--muted); min-height: 1.5em; }
pre { overflow: auto; font-size: 0.8rem; }
`;

export const SCRIPT = `
const params = new URLSearchParams(location.search);
const token = params.get("token") || "";
const form = document.getElementById("window");
const status = document.getElementById("status");
const rows = document.getElementById("rows");
const raw = document.getElementById("raw");
form.since.value = params.get("since") || "";
form.until.value = params.get("until") || "";

const num = (n, unit = "") => (n === null || n === undefined ? "-" : n.toLocaleString("en-US") + unit);
const pct = (x) => (x === null || x === undefined ? "-" : (x * 100).toFixed(1) + "%");
const sec = (ms) => (ms === null || ms === undefined ? "-" : (ms / 1000).toFixed(1) + "s");

const metrics = (d) => {
  const { tokens, checks, hookDenials } = d;
  const lines = [
    ["Window", d.window.since.slice(0, 10) + " .. " + d.window.until.slice(0, 10) + " (" + d.window.days + " days, until exclusive)"],
    ["Sessions", d.sessions.lead + " lead, " + d.sessions.subagent + " subagent"],
    ["Hand-offs per week", num(d.handoffs.perWeek) + " (" + d.handoffs.total + " over n " + d.handoffs.n + " lead sessions)"],
    ["Hook denials per 1k tool calls", "lead " + num(hookDenials.lead.per1k) + ", subagent " + num(hookDenials.subagent.per1k)],
    ["Refusal rate by model", d.refusalRate.map((m) => m.model + " " + pct(m.rate) + " (n " + m.n + ")").join(", ") || "-"],
    ["Tokens per merged PR", num(tokens.weightedPerPr) + " weighted, " + num(tokens.rawPerPr) + " raw (n " + tokens.prs + " PRs)"],
    ["Tokens by model", tokens.byModel.map((m) => m.model + " " + pct(m.share)).join(", ") || "-"],
    ["Check duration", "p50 " + sec(checks.p50Ms) + ", p95 " + sec(checks.p95Ms) + " (n " + checks.n + ")"],
    ["Check time", num(checks.hours) + " h; " + pct(checks.repeatGreenShare) + " re-ran a tree and command that had passed"],
  ];
  if (d.workit) lines.push(["Workit runs", num(d.workit.runs) + ", " + pct(d.workit.refusalRate) + " refused, " + d.workit.handoffs + " hand-offs"]);
  return lines;
};

const show = (lines) => {
  rows.replaceChildren(...lines.map(([name, value]) => {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    const td = document.createElement("td");
    th.textContent = name;
    td.textContent = value;
    tr.append(th, td);
    return tr;
  }));
};

const load = async () => {
  const query = new URLSearchParams();
  if (form.since.value) query.set("since", form.since.value);
  if (form.until.value) query.set("until", form.until.value);
  status.textContent = "Loading...";
  try {
    const res = await fetch("/api/stats?" + query, { headers: { authorization: "Bearer " + token } });
    const body = await res.json();
    raw.textContent = JSON.stringify(body, null, 2);
    if (!body.ok) {
      show([]);
      status.textContent = body.error || body.code;
      return;
    }
    show(metrics(body.data));
    status.textContent = (body.warnings || []).join("; ");
  } catch (error) {
    status.textContent = String(error);
  }
};

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const next = new URLSearchParams({ token });
  if (form.since.value) next.set("since", form.since.value);
  if (form.until.value) next.set("until", form.until.value);
  history.replaceState(null, "", "/?" + next);
  load();
});
load();

const api = (path, init = {}) =>
  fetch(path, { ...init, headers: { authorization: "Bearer " + token, ...(init.headers || {}) } })
    .then((res) => res.json());
const plain = (text) =>
  text === null || text === undefined
    ? "-"
    : new DOMParser().parseFromString(String(text), "text/html").documentElement.textContent;
const cells = (values, tag = "td") => {
  const tr = document.createElement("tr");
  tr.append(...values.map((value) => {
    const cell = document.createElement(tag);
    cell.textContent = value;
    return cell;
  }));
  return tr;
};
const when = (ms) => (ms === null ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " "));

const find = document.getElementById("find");
const sessionStatus = document.getElementById("session-status");
const sessionRows = document.getElementById("sessions");
const detail = document.getElementById("detail");

const showSession = async (id) => {
  const body = await api("/api/session?id=" + encodeURIComponent(id));
  if (!body.ok) {
    sessionStatus.textContent = plain(body.error || body.code);
    return;
  }
  const s = body.data.session;
  detail.replaceChildren(...[
    ["Title", s.title], ["Host", s.host], ["Id", s.id], ["Lead", s.lead], ["Cwd", s.cwd],
    ["Branch", s.branch], ["Model", s.model], ["Started", when(s.startedMs)], ["Updated", when(s.updatedMs)],
    ["Tokens", num(s.tokens.total)], ["Tool calls", num(s.toolCalls)], ["Refusals", num(s.refusals)],
  ].map(([name, value]) => cells([name, plain(value)], "td")));
};

const loadSessions = async () => {
  const query = new URLSearchParams();
  if (find.q.value) query.set("q", find.q.value);
  if (find.host.value) query.set("host", find.host.value);
  sessionStatus.textContent = "Loading...";
  const body = await api("/api/sessions?" + query);
  if (!body.ok) {
    sessionRows.replaceChildren();
    sessionStatus.textContent = plain(body.error || body.code);
    return;
  }
  sessionRows.replaceChildren(...body.data.sessions.map((s) => {
    const tr = cells([when(s.updatedMs), plain(s.host), plain(s.id), plain(s.model), num(s.tokens.total), plain(s.cwd)]);
    tr.addEventListener("click", () => showSession(plain(s.id)));
    return tr;
  }));
  sessionStatus.textContent = body.data.sessions.length + " of " + body.data.total + " sessions" +
    ((body.warnings || []).length ? "; " + body.warnings.map(plain).join("; ") : "");
};
find.addEventListener("submit", (event) => {
  event.preventDefault();
  loadSessions().catch((error) => (sessionStatus.textContent = String(error)));
});

const settings = document.getElementById("settings");
const settingsStatus = document.getElementById("settings-status");
const sources = document.getElementById("sources");
const drawSettings = (data) => {
  sources.replaceChildren(...data.hosts.map((host) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.name = "source";
    box.value = host;
    box.checked = !data.settings.disabledHosts.includes(host);
    label.append(box, host);
    return label;
  }));
  settings.retention.value = data.settings.retentionDays === null ? "" : data.settings.retentionDays;
};
const loadSettings = async () => {
  const body = await api("/api/settings");
  if (body.ok) drawSettings(body.data);
  else settingsStatus.textContent = body.error || body.code;
};
settings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const boxes = [...settings.querySelectorAll("input[name=source]")];
  const days = settings.retention.value.trim();
  const body = await api("/api/settings", {
    method: "POST",
    headers: { "content-type": "application/json", "x-workit-dashboard": "1" },
    body: JSON.stringify({
      disabledHosts: boxes.filter((box) => !box.checked).map((box) => box.value),
      retentionDays: days ? Number(days) : null,
    }),
  });
  if (body.ok) drawSettings(body.data);
  settingsStatus.textContent = body.ok ? "Saved; the next sync applies it." : body.error || body.code;
});
loadSettings().then(loadSessions).catch((error) => (settingsStatus.textContent = String(error)));
`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workit dashboard</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Workit stats</h1>
<form id="window">
<label>Since (UTC) <input type="date" name="since"></label>
<label>Until (UTC) <input type="date" name="until"></label>
<button type="submit">Show</button>
</form>
<p id="status"></p>
<table><tbody id="rows"></tbody></table>
<details><summary>JSON (same as workit stats --json)</summary><pre id="raw"></pre></details>
<h2>Sessions</h2>
<form id="find">
<label>Search (id, cwd, branch, model) <input type="search" name="q"></label>
<label>Host <select name="host"><option value="">any</option><option>claude-code</option><option>codex</option><option>opencode</option></select></label>
<button type="submit">Find</button>
</form>
<p id="session-status"></p>
<table><tbody id="sessions"></tbody></table>
<table><tbody id="detail"></tbody></table>
<h2>Index settings</h2>
<form id="settings">
<fieldset><legend>Sources indexed</legend><span id="sources"></span></fieldset>
<label>Keep sessions updated in the last N days (empty keeps all) <input type="number" name="retention" min="1" max="3650"></label>
<button type="submit">Save</button>
</form>
<p id="settings-status"></p>
<script>${SCRIPT}</script>
</body>
</html>
`;
