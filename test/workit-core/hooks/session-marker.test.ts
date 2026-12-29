// The session marker's stops and judges lists are read-modify-written by
// concurrent hook processes: an update must not lose another's entry, and a
// write must never leave a half-written file.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  readSessionMarker,
  takeRunEnd,
  updateSessionMarker,
  writeSessionMarker,
} from "@/packages/workit-core/src/hooks/session-marker";
import { tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const markerFile = () => {
  const root = tempRoot("workit-marker-");
  roots.push(root);
  mkdirSync(path.join(root, "hooks"));
  return path.join(root, "hooks", "skills-x.json");
};

test("G another hook writes the marker between this one's read and write, W both update stops, T neither entry is lost", () => {
  const file = markerFile();
  let raced = false;
  updateSessionMarker(file, (marker) => {
    if (!raced) {
      raced = true;
      // The concurrent hook lands its entry after this one read the marker.
      updateSessionMarker(file, (other) => ({ ...other, judges: [...other.judges, "v1"] }));
    }
    return { ...marker, stops: [...marker.stops, "verdict:abc"] };
  });
  const marker = readSessionMarker(file);
  expect(marker.stops).toEqual(["verdict:abc"]);
  expect(marker.judges).toEqual(["v1"]);
});

test("G a marker write, W it completes, T no temporary file is left beside the marker and the file is whole JSON", () => {
  const file = markerFile();
  writeSessionMarker(file, { ...readSessionMarker(file), stops: ["checks:1"] });
  expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  expect(JSON.parse(readFileSync(file, "utf8")).stops).toEqual(["checks:1"]);
});

// Root and Windows write into a directory whatever its mode says.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "G a marker that cannot be written, W a run end is taken, T nobody gets it, so no hold repeats without a record",
  () => {
    const file = markerFile();
    chmodSync(path.dirname(file), 0o500);
    try {
      expect(takeRunEnd(file, 1, true)).toBe(false);
    } finally {
      chmodSync(path.dirname(file), 0o700);
    }
    expect([takeRunEnd(file, 1, true), takeRunEnd(file, 1, true)]).toEqual([true, false]);
  },
);

test("G two instances see the same run end, W both take it, T one gets it, and the marker's other lists stay", () => {
  const file = markerFile();
  updateSessionMarker(file, (marker) => ({ ...marker, stops: ["unpushed:a"] }));
  expect([takeRunEnd(file, 4, true), takeRunEnd(file, 4, true)]).toEqual([true, false]);
  expect(readSessionMarker(file)).toMatchObject({
    stops: ["unpushed:a"],
    runEnd: { order: 4, free: true },
  });
  expect(takeRunEnd(file, 9, false)).toBe(true);
  expect(readSessionMarker(file).runEnd).toEqual({ order: 9, free: false });
});

test("G six hook processes, W each adds its entries to the marker at the same moment, T every entry is there and each run end is taken once", async () => {
  const file = markerFile();
  const gate = tempRoot("workit-marker-gate-");
  roots.push(gate);
  const script = `
    import { takeRunEnd, updateSessionMarker } from ${JSON.stringify(
      path.join(import.meta.dir, "../../../packages/workit-core/src/hooks/session-marker.ts"),
    )};
    import { existsSync, writeFileSync } from "node:fs";
    const [gate, me, file] = process.argv.slice(-3);
    writeFileSync(gate + "/ready-" + me, "");
    while (!existsSync(gate + "/go")) {}
    const taken = [];
    for (let i = 0; i < 10; i++) {
      if (takeRunEnd(file, i + 1, false)) taken.push(i + 1);
      updateSessionMarker(file, (m) => ({ ...m, stops: [...m.stops, me + "-" + i] }));
      await new Promise((next) => setTimeout(next, 5));
    }
    process.stdout.write(JSON.stringify(taken));
  `;
  const runs = [0, 1, 2, 3, 4, 5].map(
    (me) =>
      new Promise<number[]>((done, fail) => {
        const child = spawn(process.execPath, ["-e", script, gate, String(me), file], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("close", (code) =>
          code === 0 ? done(JSON.parse(out)) : fail(new Error(`exit ${code}`)),
        );
      }),
  );
  const ready = (async () => {
    while (readdirSync(gate).length < 6) await Bun.sleep(5);
    writeFileSync(path.join(gate, "go"), "");
  })();
  const [taken] = await Promise.all([Promise.all(runs), ready]);
  // A process that falls behind may find a later run end there, so not each order is taken.
  const orders = taken.flat();
  expect(orders).toContain(10);
  expect(new Set(orders).size).toBe(orders.length);
  const expected = Array.from({ length: 60 }, (_, n) => `${Math.floor(n / 10)}-${n % 10}`);
  expect(readSessionMarker(file).stops.toSorted()).toEqual(expected);
}, 60_000);

test("G a marker write cut in the middle, W the marker is updated, T what was there and the new entry are read", () => {
  const file = markerFile();
  writeSessionMarker(file, { ...readSessionMarker(file), stops: ["checks:1"], model: "opus" });
  updateSessionMarker(file, (marker) => ({ ...marker, stops: [...marker.stops, "checks:2"] }));
  appendFileSync(`${file}.log`, '\n{"id":"cut","add":{"stops":["ch');
  updateSessionMarker(file, (marker) => ({ ...marker, nudged: ["workit-debug"] }));
  expect(readSessionMarker(file)).toMatchObject({
    stops: ["checks:1", "checks:2"],
    nudged: ["workit-debug"],
    model: "opus",
  });
});

test("G a judge ends in the launcher's way while other hooks record, W it rewrites the marker file it read before them, T their entries stay", () => {
  const file = markerFile();
  updateSessionMarker(file, (marker) => ({ ...marker, judges: ["v1", "v2"] }));
  // bin/workit-hook.mjs: the whole file is one JSON object, read and renamed over.
  const read = JSON.parse(readFileSync(file, "utf8"));
  updateSessionMarker(file, (marker) => ({
    ...marker,
    nudged: ["workit-debug"],
    stops: ["verdict:a"],
  }));
  writeFileSync(file, JSON.stringify({ ...read, judges: ["v2"] }));
  expect(readSessionMarker(file)).toMatchObject({
    judges: ["v2"],
    nudged: ["workit-debug"],
    stops: ["verdict:a"],
  });
});

test("G a session marker log with thousands of appended entries, W it is replayed, T every entry and the highest runEnd stand without quadratic blowup", () => {
  const file = markerFile();
  const count = 4000;
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    lines.push(
      JSON.stringify({
        id: `id-${i}`,
        add: { stops: [`stop:${i}`], nudged: i % 10 === 0 ? [`skill-${i}`] : [] },
        runEnd: { order: i, free: i % 2 === 0 },
      }),
    );
  }
  writeFileSync(`${file}.log`, `${lines.join("\n")}\n`);
  const marker = readSessionMarker(file);
  expect(marker.stops).toHaveLength(count);
  expect(marker.stops[0]).toBe("stop:1");
  expect(marker.stops[count - 1]).toBe(`stop:${count}`);
  expect(marker.nudged).toHaveLength(count / 10);
  expect(marker.runEnd).toEqual({ order: count, free: true });
});
