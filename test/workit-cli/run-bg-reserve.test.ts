// Audit N6: a reserved name is held only while its start is alive, and a start
// whose reservation was ended runs nothing.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { supervise, type SupervisorSpec } from "@/packages/workit-cli/src/procs/supervisor";
import {
  endProc,
  openProcs,
  readExtra,
  reserveServer,
  stopProc,
} from "@/packages/workit-core/src/core/procs";
import { procTree } from "@/packages/workit-core/src/core/proc-tree";
import { readProc, upsertProc } from "@/packages/workit-core/src/store/threads/procs";

setDefaultTimeout(60_000);

const PROCS = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/procs.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-reserve-"));
  dirs.push(dir);
  const env = { ...process.env, PATH: process.env.PATH, WORKIT_STATE_DIR: path.join(dir, "state") };
  return { dir, env, ran: path.join(dir, "ran") };
};

const row = (dir: string) => ({ repo: "/r/.git", cwd: dir, cmd: "x", kind: "server" as const });

const spec = (dir: string, id: string, ran: string): SupervisorSpec => ({
  id,
  argv: ["sh", "-c", `touch ${ran}; exec sleep 60`],
  cwd: dir,
  name: "dev",
  kind: "server",
  port: null,
  session: null,
  lead: null,
  host: null,
  hostPid: null,
  repo: "/r/.git",
  branch: null,
  noLease: false,
  sources: [{ label: "workspaces.json", trust: "machine", value: { scope: false } }],
  expectedRssBytes: 1,
  sampleMs: 30_000,
  ceilingBytes: null,
});

test("Given a start that reserved the name and died before it spawned anything, When another starts, Then the name is free", () => {
  const { dir, env } = setup();
  const script = `const { openProcs, reserveServer } = await import(${JSON.stringify(PROCS)});
reserveServer(openProcs(process.env), process.env, "pdead", ${JSON.stringify(row(dir))}, { name: "dev" });
process.kill(process.pid, "SIGKILL");`;
  spawnSync(process.execPath, ["-e", script], { env, timeout: 30_000 });
  const store = openProcs(env);
  try {
    expect(readProc(store, "pdead")?.endedAt).toBeNull();
    expect(reserveServer(store, env, "pnext", row(dir), { name: "dev" })).toBeNull();
    expect(readProc(store, "pdead")?.endReason).toBe("found gone");
    // The live one now holds it; another name and another repo are free.
    expect(reserveServer(store, env, "p3", row(dir), { name: "dev" })?.id).toBe("pnext");
    expect(reserveServer(store, env, "p4", row(dir), { name: "api" })).toBeNull();
    expect(
      reserveServer(store, env, "p5", { ...row(dir), repo: "/other/.git" }, { name: "dev" }),
    ).toBeNull();
  } finally {
    store.close();
  }
});

test("Given a reservation stopped before its supervisor took over, Then the command never runs", async () => {
  const { dir, env, ran } = setup();
  const store = openProcs(env);
  try {
    reserveServer(store, env, "p1", row(dir), { name: "dev" });
    endProc(store, "p1", "stopped");
    expect(await supervise(spec(dir, "p1", ran), env)).toBe(1);
    expect(existsSync(ran)).toBe(false);
    expect(readExtra(env, "p1")?.state).toBe("failed");
  } finally {
    store.close();
  }
});

test.skipIf(process.platform === "win32")(
  "Given a start stopped after its supervisor took over, Then its command does not keep running",
  async () => {
    const { dir, env, ran } = setup();
    const store = openProcs(env);
    try {
      reserveServer(store, env, "p1", row(dir), { name: "dev" });
      const late = spec(dir, "p1", ran);
      // The budget reads this between the claim and the spawn: the stop lands there.
      Object.defineProperty(late, "expectedRssBytes", {
        get: () => {
          endProc(store, "p1", "stopped");
          return 1;
        },
      });
      expect(await supervise(late, env)).toBe(1);
      const pid = readProc(store, "p1")?.pid;
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(-pid!, 0)).toThrow();
      expect(readProc(store, "p1")?.endReason).toBe("stopped");
    } finally {
      store.close();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given a stop that read the row before the command was registered, Then it stops the command",
  async () => {
    const { dir, env } = setup();
    const store = openProcs(env);
    const server = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const ended = new Promise((resolve) => server.once("exit", resolve));
    try {
      reserveServer(store, env, "p1", row(dir), { name: "dev" });
      const stale = readProc(store, "p1")!;
      const pid = server.pid!;
      upsertProc(store, "p1", () => ({ pid, pgid: pid, pidStart: procTree.start(pid) }));
      const stopped = await stopProc(store, stale, "stopped", {
        env,
        actor: { host: "cli", session: null, agentId: null, observer: "workit_cli" } as never,
        caller: null,
      });
      expect(stopped).toMatchObject({ outcome: "stopped", signal: "SIGTERM" });
      await ended;
      expect(server.signalCode).toBe("SIGTERM");
    } finally {
      server.kill("SIGKILL");
      store.close();
    }
  },
);
