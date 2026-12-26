// #1254 parity runner: executes Node 24+ direct TS imports against
// test/fixtures/hook-prefilter.json during `cargo test`.
import { readFileSync } from "node:fs";
import { deniedUnjudged } from "../../../../packages/workit-core/src/hooks/deadline-class.ts";
import { namesYtrack } from "../../../../packages/workit-core/src/hooks/ytrack-word.ts";

const fixture = JSON.parse(
  readFileSync(new URL("../../../../test/fixtures/hook-prefilter.json", import.meta.url), "utf8"),
);

const output = {
  namesYtrack: fixture.namesYtrack.map((item) => namesYtrack(item.text)),
  deniedUnjudged: fixture.deniedUnjudged.map((item) =>
    deniedUnjudged(item.kind, item.text, item.agentType),
  ),
};

process.stdout.write(`${JSON.stringify(output)}\n`);
