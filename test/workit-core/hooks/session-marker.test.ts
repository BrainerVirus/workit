// The session marker's stops and judges lists are read-modify-written by
// concurrent hook processes: an update must not lose another's entry, and a
// write must never leave a half-written file.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
