// Issue #608: a stuck holder is marked and can be reaped, a waiter whose
// owner ended leaves the queue, `workit lock cancel` ends a wait cleanly, and
// the queue serves sessions round-robin.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cancelWaiters,
  pruneLease,
  reapStuck,
  startHeartbeat,
  groupCpuTicks,
  groupRssBytes,
  psGroupCpu,
  psGroupRss,
} from "@/packages/workit-core/src/core/heavy-lease";
import {
  acquireLease,
  autoReapReason,
  leaseSlots,
  measuredRss,
  resolveResourceSettings,
  stuckReason,
  type AcquireOptions,
  type LeaseRecord,
} from "@/packages/workit-core/src/core/resources";
import { until } from "@/test/shared/until";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const leasesDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-hygiene-"));
  dirs.push(dir);
  return path.join(dir, "leases");
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const deadPid = (): number =>
  Number(
    spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
      encoding: "utf8",
    }).stdout.trim(),
  );

const ALIVE = { alive: () => true, boot: null } as const;
const MIN = 60_000;
const NOW = Date.parse("2026-10-30T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const options = (dir: string, overrides: Partial<AcquireOptions> = {}): AcquireOptions => ({
  dir,
  slots: 1,
  check: "test",
  cwd: "/repo/mine",
  session: "s-mine",
  waitMs: 10_000,
  pollMs: 5,
  probe: ALIVE,
  ...overrides,
});

const lease = (overrides: Partial<LeaseRecord> = {}): LeaseRecord => ({
  id: "00000000-0000-4000-8000-0000000000e1",
  pid: process.pid,
  processStart: null,
  bootId: null,
  check: "test",
  cwd: "/repo/held",
  session: "s-held",
  startedAt: new Date().toISOString(),
  scope: null,
  ...overrides,
});

const writeSlot = (dir: string, record: LeaseRecord, slot = 0) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `slot-${slot}.json`), JSON.stringify(record));
};

const writeTicket = (dir: string, name: string, record: Partial<LeaseRecord>) => {
  mkdirSync(path.join(dir, "queue"), { recursive: true });
  writeFileSync(path.join(dir, "queue", name), JSON.stringify(lease(record)));
};

const queueFiles = (dir: string): string[] => {
  try {
    return readdirSync(path.join(dir, "queue"));
  } catch {
    return [];
  }
};

test("G a holder past its max hold or silent for 5 min, T it is stuck with its age; a fresh one, or an older lease without a heartbeat under the limit, is not", () => {
  expect(stuckReason(lease({ startedAt: ago(16 * MIN) }), 15 * MIN, NOW)).toBe(
    "held 16m, past its 15m limit",
  );
  expect(
    stuckReason(lease({ startedAt: ago(7 * MIN), heartbeatAt: ago(MIN) }), 15 * MIN, NOW),
  ).toBeNull();
  expect(
    stuckReason(lease({ startedAt: ago(7 * MIN), heartbeatAt: ago(6 * MIN) }), 15 * MIN, NOW),
  ).toBe("no heartbeat for 6m");
  expect(stuckReason(lease({ startedAt: ago(10 * MIN) }), 15 * MIN, NOW)).toBeNull();
  // The holder's own limit wins over the reader's.
  expect(stuckReason(lease({ startedAt: ago(3 * MIN), maxHoldMs: 2 * MIN }), 15 * MIN, NOW)).toBe(
    "held 3m, past its 2m limit",
  );
});

test("G a holder past 3x its max hold, T the next acquirer reclaims it only while it is silent", () => {
  const silent = lease({ startedAt: ago(50 * MIN), heartbeatAt: ago(20 * MIN) });
  const busy = lease({ startedAt: ago(50 * MIN), heartbeatAt: ago(MIN) });
  expect(autoReapReason(silent, 15 * MIN, NOW)).toContain("stuck: held 50m");
  expect(autoReapReason(busy, 15 * MIN, NOW)).toBeNull();
  expect(autoReapReason(lease({ startedAt: ago(40 * MIN) }), 15 * MIN, NOW)).toBeNull();
});

test("G a silent holder past its auto-reap bound, W a check acquires, T it takes the slot and reports the holder as reaped", async () => {
  const dir = leasesDir();
  writeSlot(dir, lease({ startedAt: new Date(Date.now() - 50 * MIN).toISOString() }));
  const got = await acquireLease(options(dir, { maxHoldMs: 15 * MIN, waitMs: 0 }));
  if (!got.ok) throw new Error(got.reason);
  expect(got.lease.reclaimed).toEqual([
    expect.objectContaining({ pid: process.pid, session: "s-held", reaped: true }),
  ]);
  got.lease.release();
});

test("G resources.maxHold, T the machine sets it and a repo can only lower it", () => {
  const settings = (sources: Parameters<typeof resolveResourceSettings>[0]) =>
    resolveResourceSettings(sources);
  expect(settings([]).settings.maxHoldMs).toBeUndefined();
  expect(
    settings([{ label: "m", trust: "machine", value: { maxHold: "30m" } }]).settings.maxHoldMs,
  ).toBe(30 * MIN);
  const raised = settings([{ label: "r", trust: "repo", value: { maxHold: "1h" } }]);
  expect(raised.settings.maxHoldMs).toBeUndefined();
  expect(raised.warnings.join()).toContain("a repo can only lower it");
  expect(
    settings([{ label: "r", trust: "repo", value: { maxHold: 300 } }]).settings.maxHoldMs,
  ).toBe(5 * MIN);
  expect(
    settings([{ label: "m", trust: "machine", value: { maxHold: "soon" } }]).warnings.join(),
  ).toContain("maxHold");
});

test("G a stuck holder, W lock status reads the slots, T it is marked stuck?, and reap frees only it", () => {
  const dir = leasesDir();
  writeSlot(dir, lease({ startedAt: new Date(Date.now() - 20 * MIN).toISOString() }), 0);
  writeSlot(dir, lease({ id: "00000000-0000-4000-8000-0000000000e2", pid: 4242 }), 1);
  const probe = { alive: () => true, boot: null };
  const slots = leaseSlots(dir, 2, probe, 15 * MIN);
  expect(slots[0].stuck).toContain("past its 15m limit");
  expect(slots[0].holder?.stuck).toContain("past its 15m limit");
  expect(slots[1].stuck).toBeNull();
  expect(reapStuck(dir, 2, 15 * MIN, { target: { pid: 4242 }, probe })).toEqual([]);
  const reaped = reapStuck(dir, 2, 15 * MIN, { probe });
  expect(reaped).toEqual([
    expect.objectContaining({ slot: 0, pid: process.pid, session: "s-held", check: "test" }),
  ]);
  expect(existsSync(path.join(dir, "slot-0.json"))).toBe(false);
  expect(existsSync(path.join(dir, "slot-1.json"))).toBe(true);
});

test("G a waiter whose owner ended and a holder whose process died, W the queue is next read, T the waiter is dropped and the slot freed", () => {
  const dir = leasesDir();
  const dead = deadPid();
  writeSlot(dir, lease({ pid: dead }));
  writeTicket(dir, "000000000000001-0000000000000000-orphan.json", { ownerPid: dead });
  writeTicket(dir, "000000000000002-0000000000000000-alive.json", {
    id: "00000000-0000-4000-8000-0000000000e3",
    ownerPid: process.pid,
  });
  const pruned = pruneLease(dir, 1);
  expect(pruned.map((item) => [item.kind, item.reason])).toEqual([
    ["slot", `holder pid ${dead} is gone`],
    ["waiter", `owner pid ${dead} is gone`],
  ]);
  expect(existsSync(path.join(dir, "slot-0.json"))).toBe(false);
  expect(queueFiles(dir)).toEqual(["000000000000002-0000000000000000-alive.json"]);
});

test("G a queued waiter whose owner process ends, W it polls, T it leaves the queue cancelled", async () => {
  const dir = leasesDir();
  writeSlot(dir, lease());
  const dead = deadPid();
  const got = await acquireLease(
    options(dir, { ownerPid: dead, probe: { alive: (pid) => pid !== dead, boot: null } }),
  );
  expect(got).toMatchObject({ ok: false, reason: "cancelled", by: `owner pid ${dead} is gone` });
  expect(queueFiles(dir)).toEqual([]);
});

test("G my queued waiter, W lock cancel names my session, T it leaves the queue at once and the wait ends cancelled", async () => {
  const dir = leasesDir();
  writeSlot(dir, lease());
  const waiting = acquireLease(options(dir, { session: "s-cancel-me", pollMs: 20 }));
  await until(() => queueFiles(dir).length === 1);
  const cancelled = cancelWaiters(
    dir,
    { session: "s-cancel-me" },
    "workit lock cancel s-cancel-me",
  );
  expect(cancelled).toEqual([expect.objectContaining({ session: "s-cancel-me", how: "marker" })]);
  expect(queueFiles(dir).filter((name) => name.endsWith(".json"))).toEqual([]);
  expect(await waiting).toMatchObject({
    ok: false,
    reason: "cancelled",
    by: "workit lock cancel s-cancel-me",
  });
  expect(queueFiles(dir)).toEqual([]);
});

test("G an older waiter that reads no cancel marker, W lock cancel names its pid, T it is sent SIGTERM", () => {
  const dir = leasesDir();
  writeTicket(dir, "000000000000001-0000000000000000-old.json", { pid: 31337, session: "s-old" });
  const signalled: number[] = [];
  const cancelled = cancelWaiters(dir, { pid: 31337 }, "test", {
    alive: () => true,
    boot: null,
    signal: (pid) => {
      signalled.push(pid);
      return true;
    },
  });
  expect(cancelled).toEqual([expect.objectContaining({ pid: 31337, how: "signal" })]);
  expect(signalled).toEqual([31337]);
});

test("G session A with three queued jobs and session B with one, W slots free up, T B's job is served before A's second", async () => {
  const dir = leasesDir();
  const holder = await acquireLease(options(dir, { check: "holder", session: "s-other" }));
  if (!holder.ok) throw new Error(holder.reason);
  const order: string[] = [];
  const queue = async (check: string, session: string, pid: number) => {
    const count = queueFiles(dir).length;
    const done = acquireLease(options(dir, { check, session, pid })).then((got) => {
      order.push(check);
      return got;
    });
    await until(() => queueFiles(dir).length === count + 1);
    return { check, done };
  };
  const waiters = [
    await queue("a1", "s-a", 900_101),
    await queue("a2", "s-a", 900_102),
    await queue("a3", "s-a", 900_103),
    await queue("b1", "s-b", 900_201),
  ];
  holder.lease.release();
  for (let served = 0; served < waiters.length; served += 1) {
    await until(() => order.length === served + 1);
    const got = await waiters.find((waiter) => waiter.check === order[served])?.done;
    if (!got?.ok) throw new Error("not served");
    got.lease.release();
  }
  expect(order).toEqual(["a1", "b1", "a2", "a3"]);
});

test("G a held lease, W its check prints or its group uses CPU, T the heartbeat is refreshed; silent, it is not", async () => {
  const dir = leasesDir();
  const got = await acquireLease(options(dir));
  if (!got.ok) throw new Error(got.reason);
  const read = () => (JSON.parse(readFileSync(got.lease.file, "utf8")) as LeaseRecord).heartbeatAt;
  const first = read();
  expect(first).toBe(got.lease.record.startedAt);
  let ticks = 10;
  let clock = Date.parse(first ?? "") + 1000;
  const beat = startHeartbeat(got.lease, { everyMs: 10, cpu: () => ticks, now: () => clock });
  await sleep(40);
  expect(read()).toBe(first);
  ticks = 20;
  clock += 1000;
  await until(() => read() !== first);
  const second = read();
  clock += 1000;
  beat.touch();
  // Soon, counted in looks: they share the heartbeat's event loop, so a busy machine slows both alike.
  let looks = 0;
  await until(() => (looks += 1) > 200 || read() !== second);
  expect(read()).not.toBe(second);
  beat.stop();
  got.lease.release();
});

test("G a held lease, W the heartbeat samples its group's RSS, T the peak is noted on the lease and kept as the check's measured charge when it stops (#326)", async () => {
  const dir = leasesDir();
  const got = await acquireLease(options(dir));
  if (!got.ok) throw new Error(got.reason);
  let rss = 300;
  const beat = startHeartbeat(got.lease, {
    everyMs: 10,
    rssEveryMs: 5,
    cpu: () => null,
    rss: () => rss,
  });
  await sleep(30);
  rss = 900;
  await sleep(30);
  rss = 100;
  await sleep(30);
  beat.touch();
  const peakOnLease = () =>
    (JSON.parse(readFileSync(got.lease.file, "utf8")) as LeaseRecord).peakRssBytes;
  await until(() => peakOnLease() === 900);
  beat.stop();
  expect(measuredRss(dir, "test", got.lease.record.cwd)).toBe(900);
  got.lease.release();
});

test("psGroupRss sums one process group's rss from ps (KiB); groupRssBytes reads this process's group on Linux", async () => {
  expect(psGroupRss("  10 2048\n  11 1024\n  10 4096\n", 10)).toBe(6144 * 1024);
  expect(psGroupRss("  10 2048\n", 99)).toBeNull();
  if (process.platform === "linux") {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    expect(await groupRssBytes(pgid)).toBeGreaterThan(0);
  }
  if (process.platform === "win32") expect(await groupRssBytes(10)).toBeNull();
});

test("G an RSS sample slower than the sampling interval, W the heartbeat runs, T samples never pile up and a failed one is skipped", async () => {
  const dir = leasesDir();
  const got = await acquireLease(options(dir));
  if (!got.ok) throw new Error(got.reason);
  let calls = 0;
  let release: (bytes: number) => void = () => {};
  const beat = startHeartbeat(got.lease, {
    everyMs: 1000,
    rssEveryMs: 5,
    cpu: () => null,
    rss: () => {
      calls += 1;
      if (calls === 1) return new Promise<number>((resolve) => (release = resolve));
      throw new Error("ps timed out");
    },
  });
  await sleep(60);
  expect(calls).toBe(1);
  release(700);
  await until(() => calls >= 2);
  beat.stop();
  expect(measuredRss(dir, "test", got.lease.record.cwd)).toBe(700);
  got.lease.release();
});

const fakePs = (stdout: string, status = 0) =>
  (() => ({ status, stdout, error: undefined })) as unknown as typeof spawnSync;

test("psGroupCpu sums one process group's cputime and returns null for an absent group", () => {
  const out = "  100  0:01.50\n  100 1:02:03\n  200  0:09.00\n  300 1-00:00:01\n";
  expect(psGroupCpu(100, fakePs(out))).toBe(150 + (3600 + 120 + 3) * 100);
  expect(psGroupCpu(300, fakePs(out))).toBe(86401 * 100);
  expect(psGroupCpu(999, fakePs(out))).toBeNull();
});

test("psGroupCpu returns null when ps fails", () => {
  expect(psGroupCpu(100, fakePs("  100 0:01.00\n", 1))).toBeNull();
});

test("groupCpuTicks uses ps on darwin and nothing on win32", () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(groupCpuTicks(process.pid)).toBeNull();
    Object.defineProperty(process, "platform", { value: "darwin" });
    const ticks = groupCpuTicks(1);
    expect(ticks === null || typeof ticks === "number").toBe(true);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("Given a slow async CPU probe in startHeartbeat, When ticks fire faster than the probe resolves, Then probes never pile up and a failed probe still honors touch()", async () => {
  const dir = leasesDir();
  const got = await acquireLease(options(dir));
  if (!got.ok) throw new Error(got.reason);
  const readBeat = () =>
    (JSON.parse(readFileSync(got.lease.file, "utf8")) as LeaseRecord).heartbeatAt;
  const first = readBeat();
  let calls = 0;
  let resolveFirst: (ticks: number) => void = () => {};
  let clock = Date.parse(first ?? "") + 1000;
  const beat = startHeartbeat(got.lease, {
    everyMs: 5,
    rss: () => null,
    now: () => clock,
    cpu: () => {
      calls += 1;
      if (calls === 1) return new Promise<number>((resolve) => (resolveFirst = resolve));
      return Promise.reject(new Error("ps timed out"));
    },
  });
  await sleep(40);
  // While the first async CPU probe is still pending, no second probe overlaps.
  expect(calls).toBe(1);
  resolveFirst(10);
  await until(() => calls >= 2);
  // Even if the next CPU probe rejects, an explicit touch() still refreshes heartbeatAt.
  clock += 1000;
  beat.touch();
  await until(() => readBeat() !== first);
  beat.stop();
  got.lease.release();
});
