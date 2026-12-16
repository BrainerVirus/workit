// #780 fix round (verdict mwdbd0km): the `workit youtrack …` call a deny names
// does exactly what the raw ytrack write would. It is offered only when every
// option is one the mapping carries and every value is a literal; otherwise
// the write is the user's to decide, never a placeholder call.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";
import { ytrackGate } from "@/packages/workit-core/src/hooks/ytrack-guard";
import { tempRoot } from "./hook-fixtures";

const base = realpathSync(tempRoot("workit-ytrack-mapping-"));
const root = path.join(base, "repo");
mkdirSync(root, { recursive: true });
beforeEach(() => {
  process.env.WORKIT_CONFIG_DIR = path.join(base, "config");
  process.env.WORKIT_STATE_DIR = path.join(base, "state");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

type Write = {
  verb: string;
  issue?: string;
  text?: string;
  file?: string;
  minutes?: number;
  date?: string;
  project?: string;
  summary?: string;
  description?: string;
};

/** The write a `workit youtrack …` call makes, read back from its shell words. */
const parseCall = (call: string): Write => {
  const [segment] = segmentsOf(call);
  const [workit, youtrack, verb, ...args] = segment.words;
  expect([workit, youtrack]).toEqual(["workit", "youtrack"]);
  const out: Write = { verb };
  const keys: Record<string, keyof Write> = {
    "--markdown": "text",
    "--text": "text",
    "--file": "file",
    "--date": "date",
    "--project": "project",
    "--summary": "summary",
    "--description": "description",
  };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    if (!flag.startsWith("-")) {
      out.issue = arg;
      continue;
    }
    // A bare value never starts with `-`: workit reads that as the next flag.
    const value = eq > 0 && flag !== arg ? arg.slice(eq + 1) : args[++at];
    expect(value.startsWith("-") && flag === arg, `${call}: ${flag}`).toBe(false);
    if (flag === "--minutes") out.minutes = Number(value);
    else (out as Record<string, unknown>)[keys[flag]] = value;
  }
  return out;
};

/** The one `workit youtrack …` call a deny names. */
const callIn = (reason: string): string => {
  // The posting call, past its `--show` step (#1196).
  const found = /`(workit youtrack [^`]+?)(?<! --show)`/.exec(reason);
  expect(found, reason).not.toBeNull();
  return found![1];
};

/** Raw ytrack writes and the write they make (what ytrack itself would post). */
const MAPPED: Array<[string, Write]> = [
  ["ytrack issue comment X-1 --body hi", { verb: "note", issue: "X-1", text: "hi" }],
  ["ytrack issue comment X-1 -b hi", { verb: "note", issue: "X-1", text: "hi" }],
  ["ytrack issue comment --body hi X-1", { verb: "note", issue: "X-1", text: "hi" }],
  ["ytrack issue comment X-1 --body '-1 ok'", { verb: "note", issue: "X-1", text: "-1 ok" }],
  ["ytrack issue comment X-1 --body='a b'", { verb: "note", issue: "X-1", text: "a b" }],
  ["ytrack issue comment X-1 --body-file r.md", { verb: "note", issue: "X-1", file: "r.md" }],
  ["ytrack --debug issue comment X-1 --body hi", { verb: "note", issue: "X-1", text: "hi" }],
  [
    "ytrack work-item add X-1 --duration 1h30m --text 'Code review' --date 2026-10-06",
    { verb: "time", issue: "X-1", minutes: 90, text: "Code review", date: "2026-10-06" },
  ],
  ["ytrack work-item add X-1 --duration 90", { verb: "time", issue: "X-1", minutes: 90 }],
  ["ytrack work-item add X-1 --duration 1.5h", { verb: "time", issue: "X-1", minutes: 90 }],
  [
    "ytrack work-item add X-1 --duration '2 hours 15 minutes' --text -x",
    { verb: "time", issue: "X-1", minutes: 135, text: "-x" },
  ],
  [
    "ytrack issue create -p APP -s 'Crash on start' --description 'Steps'",
    { verb: "create", project: "APP", summary: "Crash on start", description: "Steps" },
  ],
  [
    "ytrack issue create --project APP --summary S --description-file notes.md",
    { verb: "create", project: "APP", summary: "S", file: "notes.md" },
  ],
];

/** Writes the mapping cannot carry faithfully, and the part the deny names. */
const UNCARRIED: Array<[string, string]> = [
  ["ytrack --host acme issue comment X-1 --body hi", "--host"],
  ["ytrack issue create --project APP --summary S --tag a", "--tag"],
  ["ytrack issue create --project APP --summary S --field Type=Bug", "--field"],
  ["ytrack issue create --project APP --summary S --assignee me", "--assignee"],
  ["ytrack work-item add X-1 --duration 30m --type Development", "--type"],
  ["ytrack work-item add X-1 --duration 30m --meeting --text Planning", "--meeting"],
  ["ytrack work-item add X-1 --duration 2d", "--duration 2d"],
  ["ytrack work-item add X-1 --duration 1h30", "--duration 1h30"],
  ["ytrack work-item add X-1 --duration 0", "--duration 0"],
  ['ytrack issue comment X-1 --body "$HOME"', "--body"],
  ['ytrack issue comment X-1 --body "$l"', "--body"],
  ['ytrack issue comment X-1 --body "`date`"', "--body"],
  ['ytrack issue comment X-1 --body "$(date)"', "--body"],
  ["ytrack issue comment X-1 --body-file -", "standard input"],
  ["ytrack issue comment https://acme.youtrack.cloud/issue/X-1 --body hi", "the issue"],
  ["ytrack issue comment X-1", "--body"],
  ["ytrack work-item add X-1 --text t", "--duration"],
];

test("G a raw write the mapping carries, W the hook denies it, T the named call parses back to the same issue, text, minutes, date, project and summary", () => {
  for (const [command, write] of MAPPED) {
    const out = ytrackGate(root, command, "posix", true);
    expect(out?.kind, command).toBe("deny");
    expect(parseCall(callIn(out?.kind === "deny" ? out.reason : "")), command).toEqual(write);
  }
});

test("G a raw write with a part the mapping cannot carry, W the hook judges it, T no workit call is offered and the user decides", () => {
  for (const [command, part] of UNCARRIED) {
    const ask = ytrackGate(root, command, "posix", true);
    expect(ask?.kind, command).toBe("ask");
    const deny = ytrackGate(root, command, "posix", false);
    expect(deny?.kind, command).toBe("deny");
    for (const out of [ask, deny]) {
      const reason = out?.kind === "ask" || out?.kind === "deny" ? out.reason : "";
      expect(reason, command).not.toContain("`workit youtrack");
      expect(reason, command).not.toContain("<");
      expect(reason, command).toContain("cannot carry");
      expect(reason, command).toContain(part);
      expect(reason, command).toContain("the user decides");
    }
  }
});

// Decision for PR #827: a named call only for a plain command. A wrapper,
// loop, substitution, function, host override or second copy can fill in or
// repeat the write, so the named call would not do the same thing.
const NOT_PLAIN = [
  "xargs -I{} ytrack issue comment X-1 --body {} < f",
  "xargs ytrack issue comment X-1 --body hi < f",
  "find . -name '*.md' -exec ytrack issue comment X-1 --body-file {} \\;",
  "watch -n1 ytrack issue comment X-1 --body hi",
  "while true; do ytrack issue comment X-1 --body hi; done",
  "for i in 1 2; do ytrack issue comment X-1 --body hi; done",
  "ytrack issue comment X-1 --body hi; ytrack issue comment X-1 --body hi",
  "f() { ytrack issue comment X-1 --body hi; }; f; f",
  'false && T=x; ytrack issue comment X-1 --body "$T"',
  "ytrack issue comment X-1 --body-file ~/notes.md",
  "ytrack issue comment X-1 --body *",
  "YTRACK_HOST=other ytrack issue comment X-1 --body hi",
  "sudo -u other ytrack issue comment X-1 --body hi",
  "echo hi | xargs -I{} ytrack issue comment X-1 --body {}",
  "parallel ytrack issue comment X-1 --body {} ::: a b",
  "xargs -I{} bash -c 'ytrack issue comment X-1 --body {}' < f",
  "ytrack issue comment X-1 --body hi; bash -c 'watch ytrack issue comment X-1 --body hi'",
  "T='lit'; ytrack issue comment X-1 --body \"$T\"",
];

const W = "ytrack issue comment X-1 --body hi";
const PLAIN = [
  W,
  `${W} | jq .id`,
  `${W} > out.json 2>&1`,
  `${W}; echo done`,
  `${W} && ytrack issue view X-1`,
  `nohup ${W} &`,
  `timeout -k 5 30 ${W}`,
  `nice -n 5 ${W}`,
  `bash -lc '${W}'`,
  `eval "${W}"`,
  `npx -y ${W}`,
  `workit check --name y -- ${W}`,
];

test("G a ytrack write that is not a plain command, W the hook judges it, T no workit call is named: Claude Code asks, the other hosts deny", () => {
  for (const command of NOT_PLAIN) {
    expect(ytrackGate(root, command, "posix", true)?.kind, command).toBe("ask");
    const out = ytrackGate(root, command, "posix", false);
    expect(out?.kind, command).toBe("deny");
    const reason = out?.kind === "deny" ? out.reason : "";
    expect(reason, command).toContain("in their own terminal");
    expect(reason, command).not.toContain("`workit youtrack");
    // The value gap (`~`) is the value's own; every other row is not a plain command.
    if (!command.includes("~/"))
      expect(reason, command).toContain("rerun the ytrack call as one plain command");
  }
});

test("G a plain ytrack write, W the hook judges it, T both readings name the workit call", () => {
  for (const command of PLAIN)
    for (const ask of [true, false]) {
      const out = ytrackGate(root, command, "posix", ask);
      expect(out?.kind, `${ask}: ${command}`).toBe("deny");
      expect(out?.kind === "deny" ? out.reason : "", `${ask}: ${command}`).toContain(
        "`workit youtrack note X-1 --markdown hi`",
      );
    }
});

// Verdict mwddsnbw: an env assignment that reaches the ytrack call (a prefix,
// `env NAME=v`, an export earlier in the command, inside a script the gate
// enters) can change its host, account, config or binary, so no call is named.
const ENVIRONED = [
  `HOME=/x ${W}`,
  `XDG_CONFIG_HOME=/x ${W}`,
  `PATH=/x ${W}`,
  `FOO=1 ${W}`,
  `env HOME=/x ${W}`,
  `env ${W}`,
  `env -u HOME ${W}`,
  `env - ${W}`,
  `export HOME=/x; ${W}`,
  `HOME=/x; export HOME; ${W}`,
  `declare -x HOME=/x; ${W}`,
  `typeset -x HOME=/x; ${W}`,
  `set -a; HOME=/x; ${W}`,
  `set -o allexport; HOME=/x; ${W}`,
  `bash -c 'HOME=/x ${W}'`,
  `HOME=/x bash -c '${W}'`,
  `export HOME=/x; bash -c '${W}'`,
  `exec -c ${W}`,
  `exec -a yt ${W}`,
  `command -p ${W}`,
];

test("G an env assignment or env-changing option that reaches the ytrack call, W the hook judges it, T no workit call is named: Claude Code asks, the other hosts deny with the rerun hint", () => {
  for (const command of ENVIRONED) {
    expect(ytrackGate(root, command, "posix", true)?.kind, command).toBe("ask");
    const out = ytrackGate(root, command, "posix", false);
    expect(out?.kind, command).toBe("deny");
    const reason = out?.kind === "deny" ? out.reason : "";
    expect(reason, command).toContain("in their own terminal");
    expect(reason, command).not.toContain("`workit youtrack");
    expect(reason, command).toContain("rerun the ytrack call as one plain command");
  }
});

/** Each pass-through prefix, and why it cannot change what the call posts. */
const PASS_THROUGH: Array<[string, string]> = [
  ["command", "skips aliases and functions only: the same ytrack from the same PATH runs"],
  ["exec", "replaces the shell with the same ytrack, arguments and environment"],
  ["nohup", "only ignores the hangup signal"],
  ["setsid", "only starts a new session"],
  ["time", "only prints the time taken"],
  ["nice -n 5", "only lowers CPU priority"],
  ["ionice -c3", "only lowers I/O priority"],
  ["stdbuf -o0", "only changes output buffering"],
  ["chronic", "only hides output unless the call fails"],
  ["unbuffer", "only gives the call a terminal for its output"],
  ["timeout -k 5 30", "may stop the call, never changes what it sends"],
];

test("G each pass-through prefix, W it runs a plain ytrack write, T the named call stays, because the prefix cannot change what is posted", () => {
  for (const [prefix, why] of PASS_THROUGH) {
    const out = ytrackGate(root, `${prefix} ${W}`, "posix", false);
    expect(out?.kind === "deny" ? out.reason : "", `${prefix}: ${why}`).toContain(
      "`workit youtrack note X-1 --markdown hi`",
    );
  }
});

// Verdict mwde2676: a named call only when the ytrack call is the first command
// of its script. Whatever runs before it (a `cd`, any assignment, `unset`,
// `source`, `umask`, `set`, even a read) can change the directory, the
// environment or the files the call reads, so it is a write no verb covers.
const PRECEDED = [
  "cd /elsewhere && ytrack issue comment X-1 --body-file n.md",
  "pushd /elsewhere; ytrack issue comment X-1 --body-file n.md",
  `HOME=/x; ${W}`,
  `unset HOME; ${W}`,
  `source ./env.sh; ${W}`,
  `. ~/.profile; ${W}`,
  `true; ${W}`,
  `X=1; ${W}`,
  `umask 077; ${W}`,
  `set -e; ${W}`,
  `ytrack issue view X-1 && ${W}`,
  `cd /tmp && ${W}`,
  `bash -c 'cd /x && ${W}'`,
];

test("G a command before the ytrack call, W the hook judges it, T no workit call is named: Claude Code asks, the other hosts deny with the rerun hint", () => {
  for (const command of PRECEDED) {
    expect(ytrackGate(root, command, "posix", true)?.kind, command).toBe("ask");
    const out = ytrackGate(root, command, "posix", false);
    expect(out?.kind, command).toBe("deny");
    const reason = out?.kind === "deny" ? out.reason : "";
    expect(reason, command).toContain("in their own terminal");
    expect(reason, command).not.toContain("`workit youtrack");
    expect(reason, command).toContain("rerun the ytrack call as one plain command");
  }
});

test("G a second ytrack write after the first, W the hook judges it, T only the first is named", () => {
  const out = ytrackGate(root, `${W} && ytrack issue comment X-2 --body yo`, "posix", false);
  const reason = out?.kind === "deny" ? out.reason : "";
  expect(reason).toContain("`workit youtrack note X-1 --markdown hi`");
  expect(reason).not.toContain("`workit youtrack note X-2");
  expect(reason).toContain("in their own terminal");
});
