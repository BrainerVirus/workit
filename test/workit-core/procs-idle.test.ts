// The idle rule (core/procs-idle.ts) on a fake clock: the real watcher script
// runs with a `sleep` that returns at once and counts each look as 5 minutes, over a
// proc filesystem the test writes. One test uses real sockets instead (Linux).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { stampActivity } from "@/packages/workit-core/src/core/procs-activity";
import {
  blindPlan,
  idleDeps,
  idleMode,
  serverPlan,
  stackPlan,
  watcherArgv,
  watchRow,
  type IdlePlan,
} from "@/packages/workit-core/src/core/procs-idle";
import { procTree } from "@/packages/workit-core/src/core/proc-tree";
import { parseProcStatStart } from "@/packages/workit-core/src/core/store-lock";
import { removeDir } from "@/test/shared/helpers/remove-dir";

/** The fake clock: a look stands for 5 minutes, so an hour is 12 of them. */
const STEP = 300;
const HOUR = 12;
const posix = test.skipIf(process.platform === "win32");
const linux = test.skipIf(process.platform !== "linux");

const savedDeps = { ...idleDeps };
const savedTree = { ...procTree };
const dirs: string[] = [];
const children: ChildProcess[] = [];
let env: NodeJS.ProcessEnv;
let idle = "";
let proc = "";
let hooks = "";
let cgroups = "";

const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

beforeEach(() => {
  const state = temp("wk-idle-state-");
  env = { ...process.env, WORKIT_STATE_DIR: state, WORKIT_CONFIG_DIR: temp("wk-idle-config-") };
  idle = path.join(state, "procs", "idle");
  mkdirSync(idle, { recursive: true });
  proc = temp("wk-idle-proc-");
  hooks = temp("wk-idle-hooks-");
  idleDeps.proc = proc;
  cgroups = temp("wk-idle-cgroup-");
  idleDeps.cgroup = cgroups;
  procTree.start = (pid) => {
    const file = path.join(idleDeps.proc, String(pid), "stat");
    return existsSync(file) ? parseProcStatStart(readFileSync(file, "utf8")) : null;
  };
  sockets([]);
  processOf(1, "0");
  writeFileSync(
    path.join(proc, "net", "fib_trie"),
    "Local:\n     |-- 127.0.0.1\n        /32 host LOCAL\n     |-- 172.17.0.1\n        /32 host LOCAL\n     |-- 172.17.0.9\n        /32 link UNICAST\n",
  );
});
afterEach(() => {
  Object.assign(idleDeps, savedDeps);
  Object.assign(procTree, savedTree);
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
type Socket = [local: string, remote: string, state: string, inode?: number];
const HEADER = "  sl  local_address rem_address   st\n";
const table = (rows: Socket[]) =>
  HEADER +
  rows
    .map(
      ([local, remote, state, inode = 0], at) =>
        `   ${at}: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000 0 ${inode} 1\n`,
    )
    .join("");
const LOCAL = "0100007F";
/** 172.17.0.2, as the tables write it. */
const PROXY = "020011AC";
const listening = (port: number, inode = 0): Socket => [
  `${LOCAL}:${hex(port)}`,
  "00000000:0000",
  "0A",
  inode,
];
const PORTS = [4201, 4202, 4203, 4204];
/** The machine's sockets: the four servers listen, and `more`. */
const sockets = (more: Socket[], into = path.join(proc, "net")) => {
  mkdirSync(into, { recursive: true });
  writeFileSync(path.join(into, "tcp"), table([...PORTS.map((port) => listening(port)), ...more]));
  writeFileSync(path.join(into, "tcp6"), HEADER);
  const closed = more.filter(([, , state]) => state === "06").length;
  writeFileSync(
    path.join(into, "sockstat"),
    `sockets: used 9\nTCP: inuse 4 orphan 0 tw ${closed} alloc 4 mem 0\nUDP: inuse 0 mem 0\n`,
  );
};
/** A process of the fake proc filesystem. */
const processOf = (pid: number, start: string, group = pid, terminal = 0) => {
  const dir = path.join(proc, String(pid));
  mkdirSync(path.join(dir, "fd"), { recursive: true });
  const rest = [terminal, ...Array.from({ length: 14 }, () => 0)].join(" ");
  writeFileSync(path.join(dir, "stat"), `${pid} (a) b) S 1 ${group} ${group} ${rest} ${start} 0\n`);
  return dir;
};

/** A container whose first process is `pid`, with `rows` in its own network. */
const container = (pid: number, rows: Socket[]) => {
  const dir = processOf(pid, "900");
  writeFileSync(path.join(dir, "status"), `Name:\tproxy\nNSpid:\t${pid}\t1\n`);
  sockets(rows, path.join(dir, "net"));
};

const listens = (port: number): IdlePlan => ({ ...blindPlan(""), blind: null, listens: [port] });
const watch = (id: string, plan: IdlePlan, session = `s-${id}`, log: string | null = null) =>
  watchRow(env, id, { sessions: [session], log, plan });
const stamp = (session: string, busy = false, agent?: string) =>
  stampActivity(env, { session, agent: agent ?? null, busy, pid: () => null });
/** A shell line that writes `file` as `text` when a look is due. */
const put = (file: string, text: string) => {
  const from = path.join(hooks, `text-${Math.random().toString(36).slice(2)}`);
  writeFileSync(from, text);
  return `cat '${from}' > '${file}'\n`;
};

/**
 * Let the watcher take `looks` looks; `at(n)` is shell run before look n.
 * Returns the looks after which it called the CLI, and its last state.
 */
const run = async (looks: number, at: (look: number) => string | null = () => null) => {
  const bin = temp("wk-idle-bin-");
  for (let look = 1; look <= looks; look += 1) {
    const script = at(look);
    if (script) writeFileSync(path.join(hooks, `${look}.sh`), script);
  }
  const count = path.join(hooks, "count");
  writeFileSync(count, "0\n");
  writeFileSync(
    path.join(bin, "sleep"),
    `#!/bin/sh\nread -r n <'${count}'; n=$((n + 1)); echo $n >'${count}'\n[ $n -le ${looks} ] || exit 1\n` +
      `[ $n -gt 1 ] || echo "$PPID" >watch.pid\n[ ! -e '${hooks}'/$n.sh ] || . '${hooks}'/$n.sh\nexit 0\n`,
  );
  const calls = path.join(hooks, "calls");
  const cli = path.join(hooks, "cli");
  writeFileSync(cli, `#!/bin/sh\ncat '${count}' >>'${calls}'\n`);
  for (const file of [path.join(bin, "sleep"), cli]) chmodSync(file, 0o755);
  rmSync(calls, { force: true });
  const [command, ...args] = watcherArgv(env, [cli], { step: STEP });
  const child = spawn(command, args, {
    env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
    stdio: "inherit",
  });
  children.push(child);
  await new Promise((resolve) => child.once("exit", resolve));
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const state: Record<string, { idle: number; unused: number; status: string }> = {};
  for (const line of read(path.join(idle, "state")).split("\n").filter(Boolean)) {
    const words = line.split(" ");
    state[words[0]] = {
      idle: Number(words[2]),
      unused: Number(words[3]),
      status: words.slice(9).join(" ").trim(),
    };
  }
  return { calls: read(calls).split("\n").filter(Boolean).map(Number), state };
};

posix(
  "Given an open page, a request every 20 minutes, a proxy container and a server nobody touched, each with an idle session, Then only the last is due, after 2 hours",
  async () => {
    const ids = ["page", "poll", "proxy", "alone"];
    ids.forEach((id, index) => {
      watch(id, listens(PORTS[index]));
      stamp(`s-${id}`);
    });
    const page: Socket = [`${LOCAL}:${hex(4201)}`, `${LOCAL}:C001`, "01"];
    const proxy: Socket = [`010011AC:${hex(4203)}`, `${PROXY}:C003`, "01"];
    // The client closed it: only its own side stays, for a minute.
    const poll: Socket = [`${LOCAL}:C002`, `${LOCAL}:${hex(4202)}`, "06"];
    const tcp = path.join(proc, "net", "tcp");
    const quiet = table([...PORTS.map((port) => listening(port)), page, proxy]);
    const asked = table([...PORTS.map((port) => listening(port)), page, proxy, poll]);
    const { calls, state } = await run(4 * HOUR, (look) =>
      look % 4 === 1 ? put(tcp, asked) : look % 4 === 3 ? put(tcp, quiet) : null,
    );
    // The first look has nothing to compare with; then 2 hours. And once more an hour later.
    expect(calls).toEqual([2 * HOUR + 1, 3 * HOUR + 1]);
    expect(ids.map((id) => state[id].status)).toEqual(["ok", "ok", "ok", "due"]);
  },
  120_000,
);

posix(
  "Given a session at work, a subagent that runs, and a session that stirs every hour, Then nothing is due; a run whose host process died does not count",
  async () => {
    processOf(77, "500");
    watch("works", listens(4201));
    stamp("s-works");
    writeFileSync(path.join(idle, "sessions", "s-works", "lead"), "busy 77 500 1\n");
    watch("worker", listens(4202));
    stamp("s-worker");
    stamp("s-worker:child", true, "child");
    watch("stirs", listens(4203));
    stamp("s-stirs");
    watch("dead", listens(4204));
    stamp("s-dead");
    // The pid runs again, as another process.
    writeFileSync(path.join(idle, "sessions", "s-dead", "lead"), "busy 77 499 1\n");
    const lead = path.join(idle, "sessions", "s-stirs", "lead");
    const { calls, state } = await run(5 * HOUR - 1, (look) =>
      look % HOUR === 5 ? put(lead, `idle - - ${look}\n`) : null,
    );
    expect(state.works).toMatchObject({ idle: 0, status: "ok" });
    expect(state.worker).toMatchObject({ idle: 0, status: "ok" });
    expect(state.stirs.status).toBe("ok");
    expect(state.dead.status).toBe("due");
    expect(calls[0]).toBe(2 * HOUR + 1);
  },
  120_000,
);

posix(
  "Given stamps whose clock jumped by years, Then only the looks count",
  async () => {
    watch("alone", listens(4201));
    stamp("s-alone");
    const lead = path.join(idle, "sessions", "s-alone", "lead");
    writeFileSync(lead, "idle - - 1000\n");
    const { calls, state } = await run(2 * HOUR, (look) =>
      look === 10 ? put(lead, "idle - - 9999999999999\n") : null,
    );
    expect(calls).toEqual([]);
    expect(state.alone).toMatchObject({ idle: (2 * HOUR - 10) * STEP, status: "ok" });
  },
  120_000,
);

posix(
  "Given sockets or stamps that cannot be read, or none, Then nothing is due and the state says why",
  async () => {
    watch("silent", listens(4201));
    watch("torn", listens(4202));
    stamp("s-torn");
    writeFileSync(path.join(idle, "sessions", "s-torn", "lead"), "");
    watch("closed", listens(4999));
    stamp("s-closed");
    const seen = await run(2 * HOUR + 5);
    expect(seen.state.silent.status).toBe(
      "blind a session that uses it has left no sign of its activity",
    );
    expect(seen.state.torn.status).toBe("blind the activity of its session cannot be read");
    expect(seen.state.closed.status).toBe("blind its port is closed");
    rmSync(path.join(proc, "net"), { recursive: true });
    watch("alone", listens(4201));
    stamp("s-alone");
    const { state } = await run(2 * HOUR + 5);
    expect(state.alone.status).toBe("blind the sockets of this machine cannot be read");
  },
  120_000,
);

posix(
  "Given a server used while its session was idle, Then somebody else uses it and it takes 8 hours",
  async () => {
    watch("static", listens(4201));
    stamp("s-static");
    const tcp = path.join(proc, "net", "tcp");
    const free = table(PORTS.map((port) => listening(port)));
    const used = table([
      ...PORTS.map((port) => listening(port)),
      [`${LOCAL}:1069`, "0A0A0A0A:C001", "01"],
    ]);
    const { calls } = await run(8 * HOUR + 25, (look) =>
      look === 20 ? put(tcp, used) : look === 21 ? put(tcp, free) : null,
    );
    expect(calls).toEqual([8 * HOUR + 20]);
  },
  120_000,
);

posix(
  "Given a server that prints a line every hour, Then that is use",
  async () => {
    const log = path.join(hooks, "server.log");
    writeFileSync(log, "ready\n");
    watch("prints", listens(4201), "s-prints", log);
    stamp("s-prints");
    const { state } = await run(4 * HOUR, (look) =>
      look % HOUR === 5 ? `echo GET / >>'${log}'\n` : null,
    );
    expect(state.prints.status).toBe("ok");
  },
  120_000,
);

/** One container of a stack: its process, its address 172.18.0.<pid> and what is in its network. */
const boxOf = (pid: number, rows: Socket[] = [], published = true) => {
  container(pid, [listening(80), listening(5432), ...rows]);
  const id = `c${pid}`;
  writeFileSync(path.join(proc, String(pid), "cgroup"), `0::/docker-${id}.scope\n`);
  const group = path.join(cgroups, `docker-${id}.scope`);
  mkdirSync(group, { recursive: true });
  writeFileSync(path.join(group, "cgroup.procs"), `${pid}\n`);
  const ports = published ? [{ host: 18000 + pid, protocol: "tcp" }] : [];
  return { id, pid, execs: 0, ports, addresses: [`172.18.0.${pid}`] };
};
const at = (host: number, port: number | string) =>
  `${host.toString(16).toUpperCase().padStart(2, "0")}0012AC:${typeof port === "number" ? hex(port) : port}`;

posix(
  "Given stacks, When only their own containers and health checks talk, Then they are due; a client from outside is use on any port, and so is a shell in a container",
  async () => {
    const health: Socket = [`${LOCAL}:${hex(80)}`, `${LOCAL}:C002`, "06"];
    const stacks = {
      // The web server holds a connection to its own database, and to a service elsewhere.
      quiet: [
        boxOf(31, [
          health,
          [at(31, "C001"), at(32, 5432), "01"],
          [at(31, "C003"), "09090909:01BB", "01"],
        ]),
        boxOf(32, [[at(32, 5432), at(31, "C001"), "01"]], false),
      ],
      web: [boxOf(33, [[at(33, 80), at(99, "C009"), "01"]])],
      database: [boxOf(34), boxOf(35, [[at(35, 5432), at(99, "C009"), "01"]], false)],
      shell: [boxOf(36), boxOf(37, [], false)],
      gone: [boxOf(38)],
      // Asked by a container that closes the connection itself.
      proxied: [boxOf(39), boxOf(40, [], false)],
    };
    container(50, [[at(98, "C001"), at(40, 5432), "06"]]);
    for (const [id, members] of Object.entries(stacks)) {
      watch(id, stackPlan(members));
      stamp(`s-${id}`);
    }
    // `docker exec -it`: a sibling of the first process, with a terminal. A health check has none.
    for (const [pid, terminal, group] of [
      [60, 34816, 37],
      [61, 0, 31],
    ]) {
      processOf(pid, "950", pid, terminal);
      writeFileSync(
        path.join(cgroups, `docker-c${group}.scope`, "cgroup.procs"),
        `${group}\n${pid}\n`,
      );
    }
    rmSync(path.join(proc, "38"), { recursive: true });
    const { state } = await run(2 * HOUR + 1);
    const status = Object.fromEntries(Object.entries(state).map(([id, row]) => [id, row.status]));
    expect(status).toEqual({
      quiet: "due",
      web: "ok",
      database: "ok",
      shell: "ok",
      gone: "blind its containers changed",
      proxied: "ok",
    });
  },
  120_000,
);

posix(
  "Given other users' processes are hidden, Then no container can be looked into and nothing is due",
  async () => {
    watch("alone", listens(4201));
    stamp("s-alone");
    rmSync(path.join(proc, "1"), { recursive: true });
    const { state } = await run(3);
    expect(state.alone.status).toBe("blind the sockets of this machine cannot be read");
  },
);

posix("Given the last server goes, Then the watcher ends and leaves no pid file", async () => {
  watch("alone", listens(4201));
  stamp("s-alone");
  await run(100, (look) => (look === 5 ? "rm -r rows/alone\n" : null));
  expect(readFileSync(path.join(hooks, "count"), "utf8")).toBe("5\n");
  expect(existsSync(path.join(idle, "watch.pid"))).toBe(false);
});

posix("Given the CLI it calls is gone, Then the watcher ends", async () => {
  watch("alone", listens(4201));
  stamp("s-alone");
  await run(100, (look) => (look === 5 ? `rm '${path.join(hooks, "cli")}'\n` : null));
  expect(readFileSync(path.join(hooks, "count"), "utf8")).toBe("5\n");
  expect(existsSync(path.join(idle, "watch.pid"))).toBe(false);
});

posix("Given a second watcher took over, Then the first one ends", async () => {
  watch("alone", listens(4201));
  stamp("s-alone");
  await run(100, (look) => (look === 5 ? "echo 1 >watch.pid\n" : null));
  expect(readFileSync(path.join(hooks, "count"), "utf8")).toBe("5\n");
});

posix(
  "Given a process group, Then its plan has the ports that group listens on and no other",
  () => {
    const server = processOf(50, "1");
    const child = processOf(51, "1", 50);
    const other = processOf(52, "1");
    symlinkSync("socket:[111]", path.join(server, "fd", "3"));
    symlinkSync("socket:[222]", path.join(child, "fd", "9"));
    symlinkSync("socket:[333]", path.join(other, "fd", "3"));
    writeFileSync(
      path.join(proc, "net", "tcp"),
      table([listening(3000, 111), listening(24678, 222), listening(5432, 333)]),
    );
    expect(serverPlan(50)).toMatchObject({ listens: [3000, 24678], blind: null });
    rmSync(path.join(proc, "net"), { recursive: true });
    expect(serverPlan(50).blind).toContain("its sockets cannot be read");
  },
);

test("Given containers, Then a stack that publishes nothing or not TCP, runs a command, shares a network or a daemon elsewhere cannot be told", () => {
  const member = boxOf(60);
  expect(stackPlan([member])).toMatchObject({ blind: null, publishes: [18060] });
  expect(stackPlan([{ ...member, ports: [] }]).blind).toBe("it publishes no port");
  const udp = [{ host: 8080, protocol: "udp" }];
  expect(stackPlan([{ ...member, ports: udp }]).blind).toContain("not TCP");
  expect(stackPlan([{ ...member, execs: 1 }])).toMatchObject({
    blind: "a command runs in one of its containers",
    retry: true,
  });
  expect(stackPlan([member, { ...member, addresses: [] }]).blind).toContain(
    "no network of its own",
  );
  // Pid 60 is somebody else's here.
  writeFileSync(path.join(proc, "60", "cgroup"), "0::/user.slice\n");
  expect(stackPlan([member]).blind).toContain("cannot be seen from this machine");
});

test("Given config.json, Then `idleServers` is the mode, and what cannot be read is `report`", () => {
  const file = path.join(env.WORKIT_CONFIG_DIR!, "config.json");
  expect(idleMode(env)).toBe("report");
  for (const [text, mode] of [
    ['{"idleServers":"on"}', "on"],
    ['{"idleServers":"off"}', "off"],
    ['{"idleServers":"yes"}', "report"],
    ["{", "report"],
  ]) {
    writeFileSync(file, text);
    expect(idleMode(env)).toBe(mode as "on");
  }
});

linux(
  "Given real servers and real sockets, Then the one with an open page, the one asked every 20 minutes and the one behind a proxy are in use, and only the last is due",
  async () => {
    idleDeps.proc = "/proc";
    const script = `require("node:http").createServer((q, r) => r.end("hi")).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`;
    const serve = async () => {
      const child = spawn("node", ["-e", script], {
        detached: true,
        stdio: ["ignore", "pipe", "inherit"],
      });
      children.push(child);
      const port = await new Promise<string>((resolve) =>
        child.stdout.once("data", (data) => resolve(String(data).trim())),
      );
      return { pid: child.pid!, port };
    };
    const client = (code: string) => {
      const child = spawn("node", ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      return new Promise((resolve) => child.stdout.once("data", resolve));
    };
    const ids = ["page", "poll", "proxy", "alone"];
    const servers: Record<string, { pid: number; port: string }> = {};
    for (const id of ids) {
      servers[id] = await serve();
      const plan = serverPlan(servers[id].pid);
      expect(plan.listens).toEqual([Number(servers[id].port)]);
      watch(id, plan);
      stamp(`s-${id}`);
    }
    // A page's live-reload socket, and a proxy that keeps its connection.
    for (const id of ["page", "proxy"])
      await client(
        `require("node:net").connect(${servers[id].port}, "127.0.0.1", () => console.log("open"))`,
      );
    const ask = `curl -s -o /dev/null http://127.0.0.1:${servers.poll.port}/\n`;
    const { calls, state } = await run(2 * HOUR + 1, (look) => (look % 4 === 1 ? ask : null));
    expect(calls).toEqual([2 * HOUR + 1]);
    expect(ids.map((id) => state[id].status)).toEqual(["ok", "ok", "ok", "due"]);
  },
  120_000,
);

posix(
  "given a session of any host, when the watcher starts, then it carries no session of it",
  async () => {
    const bin = temp("wk-idle-bin-");
    const out = path.join(bin, "env");
    writeFileSync(
      path.join(bin, "sh"),
      `#!/bin/sh\n/usr/bin/env > "${out}.part" && /bin/mv "${out}.part" "${out}"\n`,
      { mode: 0o755 },
    );
    const session = [
      "WORKIT_SESSION_ID",
      "WORKIT_HOST",
      "WORKIT_AGENT_ID",
      "OPENCODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
    ];
    const own: NodeJS.ProcessEnv = { ...env, PATH: bin, WK_KEPT: "1" };
    for (const name of session) own[name] = "s-1";
    delete own.WORKIT_TEST_RUN;
    expect(savedDeps.watch(own)).toBeGreaterThan(0);
    for (let i = 0; i < 200 && !existsSync(out); i += 1) await Bun.sleep(25);
    const names = readFileSync(out, "utf8")
      .split("\n")
      .map((line) => line.split("=")[0]);
    expect(names).toContain("WK_KEPT");
    expect(names.filter((name) => session.includes(name))).toEqual([]);
  },
);
