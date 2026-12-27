import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../..");
const fixture = JSON.parse(readFileSync(path.join(root, "test/fixtures/shell-words.json"), "utf8"));
const oracle = JSON.parse(
  readFileSync(path.join(root, "test/workit-core/hooks/shell-oracle.allowlist.json"), "utf8"),
);
const { segmentsOf } = await import(
  pathToFileURL(path.join(root, "packages/workit-core/src/hooks/shell-words.ts")).href
);

const results = fixture.segments.map((item) => {
  const options = {};
  if (item.spans) options.spans = true;
  if (item.budget !== undefined) options.budget = item.budget;
  const segments = segmentsOf(item.command, item.dialect, options);
  const slices = item.spans
    ? segments.map((seg) => ({
        words: (seg.spans ?? []).map(([a, b]) => item.command.slice(a, b)),
        redirects: (seg.redirectSpans ?? []).map(([a, b]) => item.command.slice(a, b)),
      }))
    : undefined;
  return { name: item.name, segments, slices };
});

const oracleResults = ["posix", "powershell"].flatMap((dialect) =>
  (oracle[dialect] ?? []).map((item, idx) => ({
    name: `oracle:${dialect}:${idx}`,
    dialect,
    command: item.command,
    segments: segmentsOf(item.command, dialect, { spans: true }),
  })),
);

process.stdout.write(`${JSON.stringify({ fixture: results, oracle: oracleResults })}\n`);
