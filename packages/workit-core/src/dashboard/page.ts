// The one page `workit dashboard` serves (#1057 step 10). It ships inside the
// bundle as strings: no CDN, no asset file to resolve at run time. The script
// reads the token from its own URL, fetches /api/stats with it as a bearer
// header and writes every value with textContent, never as HTML.

export const STYLE = `
:root { color-scheme: light dark; --line: #8884; --muted: #888; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 60rem; padding: 0 1rem; }
h1 { font-size: 1.3rem; margin: 0 0 1rem; }
form { display: flex; gap: 0.75rem; align-items: end; flex-wrap: wrap; margin-bottom: 1rem; }
label { display: grid; font-size: 0.85rem; color: var(--muted); }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; width: 16rem; }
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
<script>${SCRIPT}</script>
</body>
</html>
`;
