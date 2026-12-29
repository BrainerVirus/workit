// Unit tests for anonymous cross-machine telemetry (#1257, docs/specs/stats.md):
// strict validation, probe-burst filtering, enum classification, conflict-free
// merging with invalid-file dropping, and same-OS n>=30 version comparison.
import { expect, test } from "bun:test";
import {
  CHECK_CLASSES,
  HISTOGRAM_BUCKET_COUNT,
  MODEL_FAMILIES,
  TELEMETRY_METRICS,
  TELEMETRY_OS,
  TELEMETRY_SCHEMA_VERSION,
  classifyCheckName,
  classifyModelFamily,
  compareTelemetryVersions,
  filterProbeBursts,
  mergeTelemetryPayloads,
  validateTelemetryPayload,
  type TelemetryPayload,
  type TelemetryRow,
} from "@/packages/workit-core/src/stats/telemetry";

const metricId = (name: (typeof TELEMETRY_METRICS)[number]): number =>
  TELEMETRY_METRICS.indexOf(name);
const osId = (name: (typeof TELEMETRY_OS)[number]): number => TELEMETRY_OS.indexOf(name);

const makeRow = (
  dayInt: number,
  metric: (typeof TELEMETRY_METRICS)[number],
  a: number,
  b: number,
  count: number,
  sum: number,
  buckets: readonly number[] = Array.from({ length: HISTOGRAM_BUCKET_COUNT }, () => 0),
): TelemetryRow => [dayInt, metricId(metric), a, b, count, sum, ...buckets] as TelemetryRow;

const makePayload = (overrides: Partial<TelemetryPayload> = {}): TelemetryPayload => ({
  schemaVersion: TELEMETRY_SCHEMA_VERSION,
  machine: "0123456789abcdef0123456789abcdef",
  os: osId("linux"),
  arch: 1,
  version: [4, 4, 0],
  hosts: [[1, 0, 0]],
  rows: [makeRow(20261103, "run", 2, 2, 5, 500, [2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
  ...overrides,
});

test("Given a valid integer-only telemetry payload, When validateTelemetryPayload runs, Then it accepts it", () => {
  const payload = makePayload();
  const res = validateTelemetryPayload(payload);
  expect(res.ok).toBe(true);
});

test("Given payloads with unexpected keys, strings, out-of-range numbers, bad dates or mismatched buckets, When validateTelemetryPayload runs, Then every invalid form is rejected", () => {
  const badCases: Array<[string, unknown]> = [
    ["null", null],
    ["array", []],
    ["unexpected top-level key", { ...makePayload(), repo: "acme/secret" }],
    ["missing rows", { ...makePayload(), rows: undefined }],
    ["wrong schemaVersion", makePayload({ schemaVersion: 2 })],
    ["hostname as machine", makePayload({ machine: "alice-macbook.local" })],
    ["uppercase hex machine", makePayload({ machine: "0123456789ABCDEF0123456789ABCDEF" })],
    ["short machine id", makePayload({ machine: "abcd1234" })],
    ["os out of range", makePayload({ os: 99 })],
    ["negative arch", makePayload({ arch: -1 })],
    ["version wrong length", { ...makePayload(), version: [4, 4] }],
    ["host tuple wrong length", { ...makePayload(), hosts: [[1, 0]] }],
    [
      "row wrong length (17)",
      { ...makePayload(), rows: [[20261103, 1, 2, 2, 1, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] },
    ],
    [
      "string inside row",
      {
        ...makePayload(),
        rows: [[20261103, 1, "secret", 2, 1, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      },
    ],
    [
      "float inside row",
      {
        ...makePayload(),
        rows: [[20261103, 1, 2, 2, 1.5, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      },
    ],
    [
      "NaN inside row",
      {
        ...makePayload(),
        rows: [[20261103, 1, 2, 2, Number.NaN, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      },
    ],
    [
      "negative sum inside row",
      {
        ...makePayload(),
        rows: [[20261103, 1, 2, 2, 1, -10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      },
    ],
    [
      "invalid calendar day 20260230",
      makePayload({ rows: [makeRow(20260230, "run", 2, 2, 1, 10)] }),
    ],
    [
      "metricId 0 reserved",
      makePayload({ rows: [[20261103, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] }),
    ],
    [
      "mismatched histogram bucket sum",
      makePayload({
        rows: [makeRow(20261103, "run", 2, 2, 5, 500, [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
      }),
    ],
  ];
  for (const [label, candidate] of badCases) {
    const res = validateTelemetryPayload(candidate);
    expect(res.ok, label).toBe(false);
  }
});

test("Given 25 hook denials in 30 seconds and 3 isolated denials later, When filterProbeBursts runs, Then only the >20/min probe burst is dropped", () => {
  const base = Date.parse("2026-11-03T10:00:00.000Z");
  const burst = Array.from({ length: 25 }, (_, i) => ({ at: base + i * 1_000, id: `b${i}` }));
  const normal = [
    { at: base + 300_000, id: "n1" },
    { at: base + 310_000, id: "n2" },
    { at: base + 400_000, id: "n3" },
  ];
  const filtered = filterProbeBursts([...burst, ...normal]);
  expect(filtered.dropped).toBe(25);
  expect(filtered.kept.map((e) => e.id)).toEqual(["n1", "n2", "n3"]);

  // Exactly 20 in one minute is NOT a probe burst (>20/min threshold).
  const borderline = Array.from({ length: 20 }, (_, i) => ({ at: base + i * 1_000 }));
  expect(filterProbeBursts(borderline).dropped).toBe(0);
  expect(filterProbeBursts(borderline).kept).toHaveLength(20);
});

test("Given arbitrary model and check names, When classified, Then closed enum integers are produced and unknown names map to other", () => {
  expect(MODEL_FAMILIES[classifyModelFamily("claude-opus-4-5")]).toBe("claude-opus");
  expect(MODEL_FAMILIES[classifyModelFamily("claude-sonnet-4-5")]).toBe("claude-sonnet");
  expect(MODEL_FAMILIES[classifyModelFamily("gpt-5.2-codex")]).toBe("gpt-5");
  expect(MODEL_FAMILIES[classifyModelFamily("gemini-2.5-flash")]).toBe("gemini-flash");
  expect(MODEL_FAMILIES[classifyModelFamily("acme-private-internal-model-99")]).toBe("other");

  expect(CHECK_CLASSES[classifyCheckName("unit-tests")]).toBe("test");
  expect(CHECK_CLASSES[classifyCheckName("oxlint")]).toBe("lint");
  expect(CHECK_CLASSES[classifyCheckName("typecheck")]).toBe("types");
  expect(CHECK_CLASSES[classifyCheckName("build:prod")]).toBe("build");
  expect(CHECK_CLASSES[classifyCheckName("secret-custom-script")]).toBe("other");
});

test("Given two machine payloads and one invalid payload, When mergeTelemetryPayloads runs, Then counts, sums and all 12 histogram buckets sum cleanly and the invalid payload is dropped", () => {
  const m1 = makePayload({
    machine: "11111111111111111111111111111111",
    rows: [
      makeRow(20261103, "check_event", 1, 0, 3, 6_000, [0, 0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0]),
      makeRow(20261103, "ledger_check", 1, 0, 3, 6_000, [0, 0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0]),
      makeRow(20261103, "run", 2, 2, 4, 400, [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ],
  });
  const m2 = makePayload({
    machine: "22222222222222222222222222222222",
    rows: [
      makeRow(20261103, "check_event", 1, 0, 2, 15_000, [0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0]),
      makeRow(20261103, "ledger_check", 1, 0, 2, 15_000, [0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0]),
      makeRow(20261103, "run", 2, 2, 6, 900, [1, 3, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ],
  });
  const corrupt = { ...makePayload(), extraLeak: "bad" };

  const merged = mergeTelemetryPayloads([m1, m2, corrupt]);
  expect(merged.machines).toBe(2);
  expect(merged.files).toBe(2);
  expect(merged.invalidFiles).toBe(1);
  expect(merged.runs.total).toBe(10);
  // check_event and ledger_check stay separate (5 each, never double-counted as 10).
  expect(merged.checks.n).toBe(5);
  expect(merged.checks.meanMs).toBe(4_200);
  expect(merged.ledgerChecks.n).toBe(5);
  expect(merged.ledgerChecks.meanMs).toBe(4_200);
  const checkRow = merged.mergedRows.find((r) => r[1] === metricId("check_event"));
  expect(checkRow).toEqual([
    20261103,
    metricId("check_event"),
    1,
    0,
    5,
    21_000,
    0,
    0,
    0,
    1,
    2,
    1,
    1,
    0,
    0,
    0,
    0,
    0,
  ]);
});

test("Given metrics with n<30, n>=30 on different OS, and n>=30 on same OS, When compareTelemetryVersions runs, Then only same-OS n>=30 metrics appear and >25% regressions are flagged", () => {
  const oldLinux = makePayload({
    machine: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    os: osId("linux"),
    version: [4, 3, 0],
    rows: [
      // n=40 runs (mean 100ms): will be +10% in 4.4.0 -> NOT a regression
      makeRow(20261103, "run", 2, 2, 40, 4_000, [40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      // n=20 check_event (<30): MUST be omitted
      makeRow(20261103, "check_event", 1, 0, 20, 20_000, [0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0]),
      // n=35 ledger_check (mean 2000ms): will be 3200ms (+60%) in 4.4.0 -> FLAGGED regression
      makeRow(20261103, "ledger_check", 1, 0, 35, 70_000, [0, 0, 0, 0, 35, 0, 0, 0, 0, 0, 0, 0]),
    ],
  });
  const newLinux = makePayload({
    machine: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    os: osId("linux"),
    version: [4, 4, 0],
    rows: [
      makeRow(20261105, "run", 2, 2, 40, 4_400, [0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      makeRow(20261105, "check_event", 1, 0, 25, 50_000, [0, 0, 0, 0, 25, 0, 0, 0, 0, 0, 0, 0]),
      makeRow(20261105, "ledger_check", 1, 0, 35, 112_000, [0, 0, 0, 0, 0, 35, 0, 0, 0, 0, 0, 0]),
    ],
  });
  // Different OSes (darwin only in 4.3.0, win32 only in 4.4.0) with n=50 -> MUST be omitted
  const oldDarwin = makePayload({
    machine: "cccccccccccccccccccccccccccccccc",
    os: osId("darwin"),
    version: [4, 3, 0],
    rows: [makeRow(20261103, "run", 2, 2, 50, 5_000, [50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
  });
  const newWin = makePayload({
    machine: "dddddddddddddddddddddddddddddddd",
    os: osId("win32"),
    version: [4, 4, 0],
    rows: [makeRow(20261105, "run", 2, 2, 50, 50_000, [0, 0, 0, 50, 0, 0, 0, 0, 0, 0, 0, 0])],
  });

  const cmp = compareTelemetryVersions([oldLinux, newLinux, oldDarwin, newWin], "4.3.0", "4.4.0");
  expect(cmp.omitted.unmatchedOs).toBe(2);
  expect(cmp.omitted.lowN).toBeGreaterThanOrEqual(1);
  // Every emitted metric is on linux and has oldN >= 30 and newN >= 30.
  expect(cmp.metrics.every((m) => m.os === "linux" && m.oldN >= 30 && m.newN >= 30)).toBe(true);
  expect(cmp.metrics.find((m) => m.metric === "check.duration_ms")).toBeUndefined();

  const runDuration = cmp.metrics.find((m) => m.metric === "run.duration_ms");
  expect(runDuration).toEqual({
    os: "linux",
    metric: "run.duration_ms",
    oldValue: 100,
    newValue: 110,
    oldN: 40,
    newN: 40,
    deltaPct: 0.1,
    regression: false,
  });

  const ledgerCheck = cmp.metrics.find((m) => m.metric === "ledger_check.duration_ms");
  expect(ledgerCheck).toEqual({
    os: "linux",
    metric: "ledger_check.duration_ms",
    oldValue: 2000,
    newValue: 3200,
    oldN: 35,
    newN: 35,
    deltaPct: 0.6,
    regression: true,
  });
  expect(cmp.regressions.map((r) => r.metric)).toContain("ledger_check.duration_ms");
});
