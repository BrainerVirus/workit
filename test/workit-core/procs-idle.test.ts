// The idle rule (core/procs-idle.ts) on a fake clock: the real watcher script
// runs with a `sleep` that returns at once and counts each look as 30 s, over a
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
import { removeDir } from "@/test/shared/helpers/remove-dir";

const HOUR = 120; // looks of 30 s
const posix = test.skipIf(process.platform === "win32");
const linux = test.skipIf(process.platform !== "linux");

const savedDeps = { ...idleDeps };
const dirs: string[] = [];
const children: ChildProcess[] = [];
let env: NodeJS.ProcessEnv;
let idle = "";
let proc = "";
let hooks = "";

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
  sockets([]);
  processOf(1, "0");
  writeFileSync(
    path.join(proc, "net", "fib_trie"),
    "Local:\n     |-- 127.0.0.1\n        /32 host LOCAL\n     |-- 172.17.0.1\n        /32 host LOCAL\n     |-- 172.17.0.9\n        /32 link UNICAST\n",
  );
});
afterEach(() => {
  Object.assign(idleDeps, savedDeps);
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
const processOf = (pid: number, start: string, group = pid) => {
  const dir = path.join(proc, String(pid));
  mkdirSync(path.join(dir, "fd"), { recursive: true });
  const rest = Array.from({ length: 15 }, () => "0").join(" ");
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
  watchRow(env, id, { session, log, plan });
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
  writeFileSync(path.join(bin, "cli"), `#!/bin/sh\ncat '${count}' >>'${calls}'\n`);
  for (const file of ["sleep", "cli"]) chmodSync(path.join(bin, file), 0o755);
  rmSync(calls, { force: true });
  const [command, ...args] = watcherArgv(env, [path.join(bin, "cli")]);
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
      look % 40 === 1 ? put(tcp, asked) : look % 40 === 3 ? put(tcp, quiet) : null,
    );
    // The first look has nothing to compare with; then 240 of 30 s. And once more an hour later.
    expect(calls).toEqual([2 * HOUR + 1, 3 * HOUR + 1]);
    expect(ids.map((id) => state[id].status)).toEqual(["ok", "ok", "ok", "due"]);
  },
  60_000,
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
    const { calls, state } = await run(5 * HOUR - 10, (look) =>
      look % HOUR === 50 ? put(lead, `idle - - ${look}\n`) : null,
    );
    expect(state.works).toMatchObject({ idle: 0, status: "ok" });
    expect(state.worker).toMatchObject({ idle: 0, status: "ok" });
    expect(state.stirs.status).toBe("ok");
    expect(state.dead.status).toBe("due");
    expect(calls[0]).toBe(2 * HOUR + 1);
  },
  60_000,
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
    expect(state.alone).toMatchObject({ idle: (2 * HOUR - 10) * 30, status: "ok" });
  },
  60_000,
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
    expect(seen.state.silent.status).toBe("blind its session has left no sign of its activity");
    expect(seen.state.torn.status).toBe("blind the activity of its session cannot be read");
    expect(seen.state.closed.status).toBe("blind its port is closed");
    rmSync(path.join(proc, "net"), { recursive: true });
    watch("alone", listens(4201));
    stamp("s-alone");
    const { state } = await run(2 * HOUR + 5);
    expect(state.alone.status).toBe("blind the sockets of this machine cannot be read");
  },
  60_000,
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
  90_000,
);

posix(
  "Given a server that prints a line every hour, Then that is use",
  async () => {
    const log = path.join(hooks, "server.log");
    writeFileSync(log, "ready\n");
    watch("prints", listens(4201), "s-prints", log);
    stamp("s-prints");
    const { state } = await run(4 * HOUR, (look) =>
      look % HOUR === 50 ? `echo GET / >>'${log}'\n` : null,
    );
    expect(state.prints.status).toBe("ok");
  },
  60_000,
);

posix(
  "Given a stack, When only its own containers and its health check talk to it, Then it is due; a client from outside is use, and a container that is gone cannot be told",
  async () => {
    const own = "030012AC"; // 172.18.0.3
    const inside: Socket[] = [
      [`020012AC:${hex(80)}`, `${own}:C001`, "01"],
      [`${LOCAL}:${hex(80)}`, `${LOCAL}:C002`, "06"],
    ];
    const plan = (pid: number, id: string) => {
      const dir = processOf(pid, "900");
      writeFileSync(path.join(dir, "cgroup"), `0::/system.slice/docker-${id}.scope\n`);
      sockets(inside, path.join(dir, "net"));
      return {
        ...blindPlan(""),
        blind: null,
        publishes: [18080 + pid],
        nets: [{ pid, start: "900", port: 80 }],
        peers: ["172.18.0.3"],
      };
    };
    for (const [id, pid] of [
      ["quiet", 31],
      ["asked", 32],
      ["gone", 33],
    ] as const) {
      watch(id, plan(pid, id));
      stamp(`s-${id}`);
    }
    // Straight to the container: nothing of it shows on the host.
    sockets(
      [...inside, [`020012AC:${hex(80)}`, "050012AC:C009", "01"]],
      path.join(proc, "32", "net"),
    );
    rmSync(path.join(proc, "33"), { recursive: true });
    const { state } = await run(2 * HOUR + 1);
    expect(state.quiet.status).toBe("due");
    expect(state.asked.status).toBe("ok");
    expect(state.gone.status).toBe("blind its containers changed");
  },
  60_000,
);

posix(
  "Given a proxy container that closes its connections itself, Then the trace in its own network is use; one that talks to another machine or container on the same port is not",
  async () => {
    PORTS.slice(0, 3).forEach((port) => {
      watch(`p${port}`, listens(port));
      stamp(`s-p${port}`);
    });
    container(41, [[`${PROXY}:C001`, `010011AC:${hex(4201)}`, "06"]]);
    container(42, [
      [`${PROXY}:C002`, `090011AC:${hex(4202)}`, "01"],
      [`${LOCAL}:C003`, `${LOCAL}:${hex(4202)}`, "01"],
    ]);
    const { state } = await run(2 * HOUR + 1);
    expect(state.p4201.status).toBe("ok");
    expect(state.p4202.status).toBe("due");
    expect(state.p4203.status).toBe("due");
  },
  60_000,
);

posix(
  "Given a stack behind a proxy container that closes its connections itself, Then that is use; the same from a container of the stack is not",
  async () => {
    const web = "020012AC";
    for (const [id, pid] of [
      ["asked", 31],
      ["quiet", 32],
    ] as const) {
      container(pid, []);
      const address = `172.18.0.${pid}`;
      const side = pid + 20;
      const plan = { ...blindPlan(""), blind: null, publishes: [18000 + pid] };
      const nets = [{ pid, start: "900", port: 80 }];
      watch(id, { ...plan, nets, peers: [address], members: id === "quiet" ? [pid, side] : [pid] });
      stamp(`s-${id}`);
      const at = web.replace("02", pid.toString(16).toUpperCase());
      container(side, [["630012AC:C001", `${at}:${hex(80)}`, "06"]]);
    }
    const { state } = await run(2 * HOUR + 1);
    expect(state.asked.status).toBe("ok");
    expect(state.quiet.status).toBe("due");
  },
  60_000,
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

test("Given containers, Then a stack with no published port, one that is not TCP, or a daemon elsewhere cannot be told", () => {
  const member = { id: "c0ffee", pid: 60, addresses: ["172.18.0.2"] };
  const port = { container: 80, host: 8080, protocol: "tcp" };
  expect(stackPlan([{ ...member, ports: [] }]).blind).toBe("it publishes no port");
  expect(stackPlan([{ ...member, ports: [{ ...port, protocol: "udp" }] }]).blind).toContain(
    "not TCP",
  );
  // Pid 60 is somebody else's here.
  writeFileSync(path.join(processOf(60, "1"), "cgroup"), "0::/user.slice\n");
  expect(stackPlan([{ ...member, ports: [port] }]).blind).toContain(
    "cannot be seen from this machine",
  );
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
    const { calls, state } = await run(2 * HOUR + 1, (look) => (look % 40 === 1 ? ask : null));
    expect(calls).toEqual([2 * HOUR + 1]);
    expect(ids.map((id) => state[id].status)).toEqual(["ok", "ok", "ok", "due"]);
  },
  60_000,
);
