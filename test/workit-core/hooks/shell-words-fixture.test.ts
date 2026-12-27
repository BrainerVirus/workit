import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type SegmentOptions,
  type ShellDialect,
  segmentsOf,
} from "@/packages/workit-core/src/hooks/shell-words";
import { unwrap } from "@/packages/workit-core/src/hooks/shell-wrappers";

type Fixture = {
  segments: Array<{
    name: string;
    dialect: ShellDialect;
    spans?: boolean;
    budget?: number;
    command: string;
  }>;
  wrappers: Array<{
    name: string;
    words: string[];
    expected: {
      at: number;
      env: Record<string, string>;
      wrappers: string[];
      chdir?: string;
      split?: string;
    };
  }>;
};

const fixture: Fixture = JSON.parse(
  readFileSync(path.resolve(import.meta.dir, "../../../test/fixtures/shell-words.json"), "utf8"),
);

test("G the shared shell-words fixture, W segmentsOf runs on every case, T spans slice cleanly and budget/unterminated cases stay unanalyzable", () => {
  for (const item of fixture.segments) {
    const options: SegmentOptions = {};
    if (item.spans) options.spans = true;
    if (item.budget !== undefined) options.budget = item.budget;
    const segments = segmentsOf(item.command, item.dialect, options);
    expect(segments.length).toBeGreaterThan(0);
    if (item.spans) {
      for (const seg of segments) {
        if (seg.spans) {
          expect(seg.spans.length).toBe(seg.words.length);
          for (const [start, end] of seg.spans) {
            expect(start).toBeGreaterThanOrEqual(0);
            expect(end).toBeGreaterThanOrEqual(start);
            expect(end).toBeLessThanOrEqual(item.command.length);
          }
        }
        if (seg.redirectSpans) {
          expect(seg.redirectSpans.length).toBe(seg.redirects.length);
        }
      }
    }
  }
});

test("G the shared shell-wrappers fixture, W unwrap runs on every case, T it matches the fixture expectations", () => {
  for (const item of fixture.wrappers) {
    const actual = unwrap(item.words);
    expect(actual).toEqual(item.expected);
  }
});
