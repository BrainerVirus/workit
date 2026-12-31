// The idle rule of the process registry (#1248): a server or stack that an
// agent's session started goes when its session family was idle for 2 hours AND
// nobody used it for 2 hours. Whatever cannot be read counts as in use.
//
//   - Time is counted, never compared: a small watcher (`sh`, with one `awk`
//     per look) looks every 30 s and adds 30 s. Its `sleep` stands still while
//     the machine does, so a laptop that slept or a clock that jumped adds none.
//   - The session is idle while its stamps (procs-activity.ts) do not change
//     and none says `busy` for a host process that lives.
//   - A server is used by a connection on a port it listens on, open or closed
//     less than a minute ago (TIME_WAIT lasts 60 s), and by a line in its log.
//     A stack is used by a connection on a port it publishes, by one between a
//     container of its own and any other client, on any port, and by a shell in
//     one (`docker exec`); what its own containers say to each other is not.
//   - Whoever closes a connection keeps its TIME_WAIT, so a proxy in a container
//     leaves the only trace in its own network: every container is looked into.
//   - Used while its session was idle, it is used by somebody else, a person
//     with a page open perhaps: then it takes 8 hours.
//   - The watcher only counts. Once a row is due it runs `workit stop --idle`,
//     which reads everything again before it reports or stops (procs.ts).
//
// Linux only. lsof on macOS does not show a connection that has closed, so a
// request now and then would be missed; Windows has no start time to check.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOST_SESSION_ID_VARS } from "./host-shell-vars";
import { activityDir, idleDir } from "./procs-stamp";
import { identity, procTree } from "./proc-tree";
import { configDir } from "./workit-paths.mjs";

export const IDLE_MODES = ["on", "report", "off"] as const;
export type IdleMode = (typeof IDLE_MODES)[number];
const DEFAULT_MODE: IdleMode = "report";

/** `idleServers` in config.json; a value or file that cannot be read stops nothing (`report`). */
export function idleMode(env: NodeJS.ProcessEnv): IdleMode {
  let text: string;
  try {
    text = fs.readFileSync(path.join(configDir(env), "config.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? DEFAULT_MODE : "report";
  }
  try {
    const { idleServers } = JSON.parse(text) as { idleServers?: unknown };
    if (idleServers === undefined) return DEFAULT_MODE;
    return IDLE_MODES.find((mode) => mode === idleServers) ?? "report";
  } catch {
    return "report";
  }
}

const IDLE_SECONDS = 2 * 3_600;
const PERSON_SECONDS = 8 * 3_600;
const LOOK_SECONDS = 30;

/** Seams for tests: the proc filesystem, and how the watcher starts. */
export const idleDeps = {
  proc: "/proc",
  cgroup: "/sys/fs/cgroup",
  /** Start the watcher and return its pid; a test run (WORKIT_TEST_RUN) starts none. */
  watch: (env: NodeJS.ProcessEnv): number | null =>
    env.WORKIT_TEST_RUN === undefined ? startWatcher(env) : null,
};

/** How a row's use is seen. */
export type IdlePlan = {
  /** Ports it listens on itself, on this machine. */
  listens: number[];
  /** Host ports its containers publish. */
  publishes: number[];
  /** The stack's containers: the first process of each, and the cgroup directory all its processes are in. */
  nets: Array<{ pid: number; start: string; cgroup: string }>;
  /** The IPv4 addresses of those containers. */
  peers: string[];
  /** Why its use cannot be seen; null when it can. */
  blind: string | null;
  /** Worth another look soon: it is starting, or it changed. */
  retry: boolean;
};
export const blindPlan = (why: string, retry = false): IdlePlan => ({
  listens: [],
  publishes: [],
  nets: [],
  peers: [],
  blind: why,
  retry,
});

const hexPort = (port: number): string => port.toString(16).toUpperCase().padStart(4, "0");
/** An IPv4 address as the socket tables write it. */
const hexAddress = (address: string): string =>
  address
    .split(".")
    .map((part) => Number(part).toString(16).toUpperCase().padStart(2, "0"))
    .toReversed()
    .join("");

const planText = (plan: IdlePlan, sessions: number): string => {
  const lines = [
    `sessions ${sessions}`,
    ...plan.listens.map((port) => `listen ${hexPort(port)}`),
    ...plan.publishes.map((port) => `port ${hexPort(port)}`),
    ...plan.nets.map((net) => `net ${net.pid} ${net.start} ${net.cgroup}`),
    ...plan.peers.map((peer) => `peer ${hexAddress(peer)}`),
    ...(plan.blind === null ? [] : [`blind ${plan.blind}`]),
  ].toSorted();
  const rev = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
  return [`rev ${rev}`, ...lines, ...(plan.retry ? ["retry"] : []), ""].join("\n");
};

/** The ports the processes of group (and session) `pgid` listen on, by the sockets they hold. */
export function serverPlan(pgid: number | null): IdlePlan {
  const { proc } = idleDeps;
  if (pgid === null) return blindPlan("its process group is not known");
  const inodes = new Set<string>();
  try {
    for (const pid of fs.readdirSync(proc)) {
      if (!/^\d+$/u.test(pid)) continue;
      try {
        const stat = fs.readFileSync(path.join(proc, pid, "stat"), "utf8");
        const [, , group, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (Number(group) !== pgid && Number(session) !== pgid) continue;
        const dir = path.join(proc, pid, "fd");
        for (const fd of fs.readdirSync(dir)) {
          let target = "";
          try {
            target = fs.readlinkSync(path.join(dir, fd));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          const inode = /^socket:\[(\d+)\]$/u.exec(target)?.[1];
          if (inode) inodes.add(inode);
        }
      } catch (error) {
        // Ended meanwhile; one that cannot be read may hold the port.
        if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    const listens = new Set<number>();
    for (const table of ["tcp", "tcp6"]) {
      const file = path.join(proc, "net", table);
      if (table === "tcp6" && !fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, "utf8").split("\n").slice(1)) {
        const field = line.trim().split(/\s+/u);
        if (field[3] === "0A" && inodes.has(field[9]))
          listens.add(Number.parseInt(field[1].split(":")[1], 16));
      }
    }
    // A unix socket shows no clients and a UDP port no connections.
    const holds = (table: string, inode: number, open: (field: string[]) => boolean): boolean =>
      (readText(path.join(proc, "net", table)) ?? "").split("\n").some((line) => {
        const field = line.trim().split(/\s+/u);
        return inodes.has(field[inode]) && open(field);
      });
    if (holds("unix", 6, (field) => Number.parseInt(field[3], 16) === 0x10000))
      return blindPlan("it also listens on a unix socket");
    if (["udp", "udp6"].some((table) => holds(table, 9, (field) => /^0+:0+$/u.test(field[2]))))
      return blindPlan("it also has a UDP port open");
    if (!listens.size) return blindPlan("it listens on no TCP port", true);
    return { ...blindPlan(""), blind: null, listens: [...listens] };
  } catch (error) {
    return blindPlan(
      `its sockets cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
}

/** A running container as docker describes it. */
export type StackMember = {
  id: string;
  pid: number;
  /** Commands that `docker exec` runs in it now. */
  execs: number;
  ports: Array<{ host: number; protocol: string }>;
  addresses: string[];
};

/** The published ports of a stack, on the host and in the containers behind them. */
export function stackPlan(members: readonly StackMember[]): IdlePlan {
  const plan: IdlePlan = { ...blindPlan(""), blind: null };
  for (const { id, pid, execs, ports, addresses } of members) {
    if (execs) return blindPlan("a command runs in one of its containers", true);
    const own = addresses.filter((address) => /^\d+(?:\.\d+){3}$/u.test(address));
    // The network of the host or of another container: its traffic is not told from theirs.
    if (!own.length) return blindPlan("one of its containers has no network of its own");
    plan.peers.push(...own);
    if (ports.some(({ protocol }) => protocol !== "tcp"))
      return blindPlan("it publishes a port that is not TCP");
    let start: string | null = null;
    let cgroup = "";
    try {
      // A daemon elsewhere (a VM, another host) names pids that are somebody else's here.
      const text = fs.readFileSync(path.join(idleDeps.proc, String(pid), "cgroup"), "utf8");
      cgroup = /^0::(\/\S+)$/mu.exec(text)?.[1] ?? "";
      if (cgroup.includes(id)) start = procTree.start(pid);
    } catch {
      // Gone, or not ours to read.
    }
    if (start === null) return blindPlan("its containers cannot be seen from this machine", true);
    plan.publishes.push(...ports.map((port) => port.host));
    plan.nets.push({ pid, start, cgroup: path.join(idleDeps.cgroup, cgroup) });
  }
  return plan.publishes.length ? plan : blindPlan("it publishes no port");
}

// ---------------------------------------------------------------------------
// the files the watcher reads, and what it writes

const rowDir = (env: NodeJS.ProcessEnv, id: string): string => path.join(idleDir(env), "rows", id);
const pidFile = (env: NodeJS.ProcessEnv): string => path.join(idleDir(env), "watch.pid");

const replace = (file: string, text: string): void => {
  const temp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
};
const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const link = (target: string, file: string): void => {
  try {
    fs.symlinkSync(path.relative(path.dirname(file), target), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
};

/** Watch the row `id`; a plan that changed starts its count again. */
export function watchRow(
  env: NodeJS.ProcessEnv,
  id: string,
  row: { sessions: string[]; log: string | null; plan: IdlePlan },
): void {
  const dir = rowDir(env, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  row.sessions.forEach((session, at) =>
    link(activityDir(env, session), path.join(dir, `session${at}`)),
  );
  if (row.log) link(row.log, path.join(dir, "log"));
  replace(path.join(dir, "plan"), planText(row.plan, row.sessions.length));
}

/** Stop watching the row `id`: it ended, or it is kept. */
export const unwatchRow = (env: NodeJS.ProcessEnv, id: string): void =>
  fs.rmSync(rowDir(env, id), { recursive: true, force: true });

export const watchedRows = (env: NodeJS.ProcessEnv): string[] => {
  try {
    return fs.readdirSync(path.join(idleDir(env), "rows"));
  } catch {
    return [];
  }
};

export type IdleState = {
  id: string;
  /** Seconds its session, and the row itself, were seen without use. */
  idle: number;
  unused: number;
  /** Counts the times it was due and then used again: one report for each. */
  episode: number;
  due: boolean;
  /** Why it cannot be told; null when it can. */
  blind: string | null;
};

const parseState = (text: string): Map<string, IdleState> =>
  new Map(
    text.split("\n").flatMap((line) => {
      const [id, , idle, unused, , , , episode, , status, ...why] = line.split(" ");
      if (!status) return [];
      return [
        [
          id,
          {
            id,
            idle: Number(idle),
            unused: Number(unused),
            episode: Number(episode),
            due: status === "due",
            blind: status === "blind" ? why.join(" ") : null,
          },
        ] as const,
      ];
    }),
  );

const watcherAlive = (env: NodeJS.ProcessEnv): boolean => {
  const [pid, start] = (readText(pidFile(env)) ?? "").trim().split(" ");
  return Number(pid) > 0 && identity(Number(pid), start ?? null) === "same";
};

/** What the watcher last saw; null when none runs. */
export const idleStates = (env: NodeJS.ProcessEnv): Map<string, IdleState> | null =>
  watcherAlive(env) ? parseState(readText(path.join(idleDir(env), "state")) ?? "") : null;

/** Was this episode of `state` reported before? Marks it so. */
export function firstReport(env: NodeJS.ProcessEnv, state: IdleState): boolean {
  const file = path.join(rowDir(env, state.id), "told");
  if (readText(file) === String(state.episode)) return false;
  replace(file, String(state.episode));
  return true;
}

// One look. Reads rows/<id>/plan and the stamps behind rows/<id>/session<n>, and
// prints a state line per row: id, plan rev, idle s, unused s, stamp sum, log
// size, used by somebody else, episode, s to the next call, status, why.
// Exit 10: a row is due or changed, so the CLI is to look. POSIX awk only (mawk,
// gawk, busybox and the one-true-awk of macOS): a comparison in the arguments of
// `printf` stands in parentheses.
const LOOK = String.raw`
function short(x) { return substr(x, 1, 24) == "0000000000000000FFFF0000" ? substr(x, 25) : x }
function loop(x) { return x == "00000000000000000000000001000000" || (length(x) == 8 && x ~ /7F$/) }
# The fields of a process after its name: f[2] its parent, f[5] its terminal, f[20] its start.
function process(pid, f,  file, s) {
  file = proc "/" pid "/stat"; s = ""
  if ((getline s < file) <= 0) s = ""
  close(file); sub(/^.*\) /, "", s)
  return split(s, f, " ") > 20
}
function lives(pid, start,  f) { return process(pid, f) && f[20] == start }
# Does somebody have a shell in the container of process pid? 2: that cannot be told.
# What docker exec starts is no child of the first process but its sibling.
function entered(pid, dir,  file, p, f, parent, found, seen) {
  if (process(pid, f)) parent = f[2]
  file = dir "/cgroup.procs"
  while ((getline p < file) > 0) {
    seen = 1
    if (p != pid && process(p, f) && f[2] == parent && f[5] != 0) found = 1
  }
  close(file)
  return seen ? found : 2
}
function decimal(hex,  i, n) {
  for (i = 1; i <= length(hex); i++) n = n * 16 + index("0123456789ABCDEF", substr(hex, i, 1)) - 1
  return n
}
# The IPv4 addresses of this machine, from the routes to itself.
function addresses(  file, s, f, last) {
  file = proc "/net/fib_trie"
  while ((getline s < file) > 0) {
    split(s, f, " ")
    if (f[1] == "|--") last = f[2]
    else if (f[1] == "/32" && f[2] == "host" && f[3] == "LOCAL") here[last] = 1
  }
  close(file)
}
function dotted(x) {
  return decimal(substr(x, 7, 2)) "." decimal(substr(x, 5, 2)) "." decimal(substr(x, 3, 2)) "." decimal(substr(x, 1, 2))
}
# Closed connections (TIME_WAIT) that the network of process pid still holds: cheap to ask.
function closing(pid,  file, s, f, n) {
  file = proc "/" pid "/net/sockstat"; n = 1
  while ((getline s < file) > 0) if (s ~ /^TCP:/) { split(s, f, " "); n = f[7] }
  close(file)
  return n > 0
}
# The connections of a network: of the machine (pid 1) or of a container, by its
# first process. near: who talks to which local port; far: whom it talks to. A
# table costs the kernel milliseconds, so each is read once.
function sockets(pid,  dir, t, file, s, f, a, b, lines) {
  if (pid in read) return read[pid]
  read[pid] = 1; dir = proc (pid == 1 ? "" : "/" pid) "/net"
  for (t = 1; t <= 2; t++) {
    file = dir "/tcp" (t == 2 ? "6" : ""); lines = 0
    while ((getline s < file) > 0) {
      if (!lines++) continue
      split(s, f, " "); split(f[2], a, ":"); split(f[3], b, ":")
      if (f[4] == "0A") { listening[pid, a[2]] = 1; continue }
      if (f[4] == "07") continue
      a[1] = short(a[1]); b[1] = short(b[1])
      if (pid == 1) open[a[2]] = 1
      else near[pid] = near[pid] " " a[2] ":" b[1]
      far[pid, b[1]] = 1
      # To this machine; an IPv6 address may be its own, so it is taken for that.
      if (pid == 1 ? loop(b[1]) || a[1] == b[1] : !loop(b[1]) && (length(b[1]) > 8 || dotted(b[1]) in here)) far[pid, "here", b[2]] = 1
    }
    close(file)
    if (t == 1 && !lines) read[pid] = 0
  }
  return read[pid]
}
BEGIN {
  while ((getline s < "state") > 0) { split(s, f, " "); old[f[1]] = s }
  close("state")
  cmd = "ls -lnL rows/*/log 2>/dev/null"
  while ((cmd | getline s) > 0) { split(s, f, " "); if (match(s, /rows\/[^\/]*\/log$/)) { split(substr(s, RSTART), a, "/"); size[a[2]] = f[5] } }
  close(cmd)
  addresses()
  readable = sockets(1)
  # With other users' processes hidden (hidepid) no container can be looked into.
  s = ""; if ((getline s < (proc "/1/stat")) <= 0) readable = 0
  # The clients on the machine itself, then those in containers. An open connection of a container shows on the other side too; only a closed one hides there.
  spaces[++m] = 1
  while ((getline s < "spaces") > 0) { split(s, f, /[ \t]+/); if (f[2] > 1 && closing(f[2])) { spaces[++m] = f[2]; sockets(f[2]) } }
  for (i = 1; i < ARGC; i++) {
    split(ARGV[i], a, "/"); id = a[2]
    if (a[3] != "plan") {
      s = ""; if ((getline s < ARGV[i]) <= 0) s = ""
      close(ARGV[i]); k = split(s, f, " ")
      if (!((id, a[3]) in stamped)) { stamped[id, a[3]] = 1; stamps[id]++ }
      if (k != 4 || (f[1] != "busy" && f[1] != "idle")) { torn[id] = 1; continue }
      sum[id] += f[4]
      if (f[1] == "busy" && (f[2] == "-" || lives(f[2], f[3]))) busy[id] = 1
      continue
    }
    while ((getline s < ARGV[i]) > 0) {
      split(s, f, " "); if (!(id in rev)) ids[++n] = id
      if (f[1] == "rev") rev[id] = f[2]
      else if (f[1] == "sessions") sessions[id] = f[2]
      else if (f[1] == "listen" || f[1] == "port") { ports[id] = ports[id] " " f[2]; if (f[1] == "listen") serves[id] = 1 }
      else if (f[1] == "net") { nets[id] = nets[id] " " f[2]; began[f[2]] = f[3]; group[f[2]] = f[4]; member[id, f[2]] = 1 }
      else if (f[1] == "peer") { peer[id, f[2]] = 1; peers[id] = peers[id] " " f[2] }
      else if (f[1] == "blind") why[id] = substr(s, 7)
      else if (f[1] == "retry") retry[id] = 1
    }
    close(ARGV[i])
  }
  for (i = 1; i <= n; i++) {
    id = ids[i]
    if (why[id] == "" && stamps[id] < sessions[id]) why[id] = "a session that uses it has left no sign of its activity"
    if (why[id] == "" && torn[id]) why[id] = "the activity of its session cannot be read"
    if (why[id] == "" && !readable) why[id] = "the sockets of this machine cannot be read"
    k = split(ports[id], p, " ")
    for (j = 1; j <= k; j++) {
      if (p[j] in open) used[id] = 1
      for (l = 1; l <= m; l++) if (!((id, spaces[l]) in member) && ((spaces[l], "here", p[j]) in far)) used[id] = 1
      if (serves[id] && readable && !((1, p[j]) in listening)) { retry[id] = 1; if (why[id] == "") why[id] = "its port is closed" }
    }
    k = split(peers[id], p, " ")
    for (j = 1; j <= k; j++) for (l = 1; l <= m; l++)
      if (!((id, spaces[l]) in member) && ((spaces[l], p[j]) in far)) used[id] = 1
    k = split(nets[id], p, " ")
    for (j = 1; j <= k; j++) {
      if (!lives(p[j], began[p[j]])) { retry[id] = 1; if (why[id] == "") why[id] = "its containers changed" }
      # Nothing closed there: an open connection is still seen every fourth look, and on the last one.
      else if (turn % 4 == 0 || closing(p[j])) {
        if (!sockets(p[j]) && why[id] == "") why[id] = "the sockets of its containers cannot be read"
        q = split(near[p[j]], b, " ")
        for (r = 1; r <= q; r++) {
          split(b[r], a, ":")
          if (((p[j], a[1]) in listening) && !loop(a[2]) && !((id, a[2]) in peer)) used[id] = 1
        }
      }
      shell = entered(p[j], group[p[j]])
      if (shell == 1) used[id] = 1
      if (shell == 2 && why[id] == "") why[id] = "the processes in its containers cannot be seen"
    }
    known = split(old[id], o, " ") >= 10 && o[2] == rev[id]
    if (!known) { o[3] = 0; o[4] = 0; o[7] = 0; o[9] = 0; if (o[8] == "") o[8] = 0 }
    if (known && (id in size) && size[id] != o[6]) used[id] = 1
    quiet = known && !busy[id] && sprintf("%.0f", sum[id]) == o[5]
    idle = quiet && why[id] == "" ? o[3] + step : 0
    unused = known && !used[id] && why[id] == "" ? o[4] + step : 0
    person = o[7] || (used[id] && idle >= 120) ? 1 : 0
    due = why[id] == "" && known && idle >= ${IDLE_SECONDS} && unused >= (person ? ${PERSON_SECONDS} : ${IDLE_SECONDS})
    if (known && o[10] == "due" && !due) o[8]++
    wait = due || retry[id] ? o[9] - step : 0
    if ((due || retry[id]) && wait <= 0) { call = 1; wait = due ? 3600 : 600 }
    printf "%s %s %.0f %.0f %.0f %s %d %d %.0f %s %s\n", id, rev[id], idle, unused, sum[id], ((id in size) ? size[id] : "-"), person, o[8], wait, (due ? "due" : (why[id] == "" ? "ok" : "blind")), why[id]
    split("", o)
  }
  exit call ? 10 : 0
}`;

// The first process of every container: pid 1 in its own pid namespace.
const SPACES = `LC_ALL=C grep -hsE '^NSpid:.*[[:space:]]1$' "$proc"/[0-9]*/status >"$spaces"`;

// Two watchers can be started at once: the one whose pid is not in watch.pid goes.
const WATCH = String.raw`
cd "$1" || exit 1
proc=$2 step=$3 pause=$4 look=$5 spaces=spaces turn=0
shift 5
while sleep "$pause"; do
  read -r pid rest <watch.pid && [ "$pid" = "$$" ] || exit 0
  # Uninstalled, or moved by an upgrade: nothing could act on a count.
  for file in "$1" "$2"; do
    case $file in /*) [ -e "$file" ] || { rm -f watch.pid state; exit 0; } ;; esac
  done
  for plan in rows/*/plan; do break; done
  [ -e "$plan" ] || { rm -f watch.pid state; exit 0; }
  # A container that came since can hide a use for 5 minutes at most.
  [ $((turn % 10)) = 0 ] && ${SPACES}
  LC_ALL=C awk -v proc="$proc" -v step="$step" -v turn=$turn "$look" rows/*/plan rows/*/session*/* >state.new
  code=$?
  turn=$(((turn + 1) % 20))
  [ $code = 0 ] || [ $code = 10 ] || { rm -f watch.pid; exit 1; }
  mv -f state.new state
  [ $code = 10 ] && "$@" </dev/null >watch.log 2>&1
done`;

/** The argv of a watcher that takes one look every `pause` s and counts it as `step` s. */
export const watcherArgv = (
  env: NodeJS.ProcessEnv,
  call: readonly string[],
  { step = LOOK_SECONDS, pause = LOOK_SECONDS } = {},
): string[] => [
  "sh",
  "-c",
  WATCH,
  "workit-idle-watch",
  idleDir(env),
  idleDeps.proc,
  String(step),
  String(pause),
  LOOK,
  ...call,
];

/** One more look, now, that counts no time and changes nothing the watcher keeps. */
export function lookAgain(env: NodeJS.ProcessEnv): Map<string, IdleState> {
  const script = `cd "$1" || exit 1\nproc=$2 spaces=spaces\n${SPACES}\nLC_ALL=C exec awk -v proc="$2" -v step=0 -v turn=0 "$3" rows/*/plan rows/*/session*/*`;
  const run = spawnSync("sh", ["-c", script, "sh", idleDir(env), idleDeps.proc, LOOK], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return run.status === 0 || run.status === 10 ? parseState(run.stdout) : new Map();
}

/** The CLI this process runs, as the watcher calls it. */
const ownCall = (): string[] => [process.execPath, process.argv[1] ?? "", "stop", "--idle"];

function startWatcher(env: NodeJS.ProcessEnv): number | null {
  // It outlives the session that started it, and acts for none.
  const own: NodeJS.ProcessEnv = { ...env };
  for (const key of [
    "WORKIT_SESSION_ID",
    "WORKIT_HOST",
    "WORKIT_AGENT_ID",
    ...Object.values(HOST_SESSION_ID_VARS),
  ])
    delete own[key];
  const [command, ...args] = watcherArgv(env, ownCall());
  const child = spawn(command, args, {
    cwd: idleDir(env),
    env: own,
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
  return child.pid ?? null;
}

/** One watcher runs while there is a row to watch, on the CLI that asks: an upgrade replaces it. */
export function ensureWatcher(env: NodeJS.ProcessEnv): void {
  const entry = createHash("sha256")
    .update([...ownCall(), WATCH, LOOK].join("\0"))
    .digest("hex")
    .slice(0, 12);
  const mine = (readText(pidFile(env)) ?? "").trim().split(" ")[2] === entry;
  const alive = watcherAlive(env);
  // What happened since a dead one counted, nobody saw.
  if (!alive) fs.rmSync(path.join(idleDir(env), "state"), { force: true });
  if (!watchedRows(env).length || (mine && alive)) return;
  const pid = idleDeps.watch(env);
  if (pid !== null) replace(pidFile(env), `${pid} ${procTree.start(pid)} ${entry}\n`);
}

/** End the watcher and forget what it counted: the rule is off. */
export function endWatch(env: NodeJS.ProcessEnv): void {
  for (const name of ["watch.pid", "state", "rows"])
    fs.rmSync(path.join(idleDir(env), name), { recursive: true, force: true });
}

const STAMPS_KEPT_MS = 7 * 24 * 3_600_000;

/** Drop the stamps of sessions that did nothing for a week and have no row left. */
export function pruneActivity(env: NodeJS.ProcessEnv, sessions: readonly string[]): void {
  const kept = new Set(sessions.map((session) => activityDir(env, session)));
  const root = path.join(idleDir(env), "sessions");
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (kept.has(dir)) continue;
      const last = fs
        .readdirSync(dir)
        .map((file) => fs.statSync(path.join(dir, file)).mtimeMs)
        .reduce((a, b) => Math.max(a, b), fs.statSync(dir).mtimeMs);
      if (Date.now() - last > STAMPS_KEPT_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Another sweep took it.
    }
  }
}
