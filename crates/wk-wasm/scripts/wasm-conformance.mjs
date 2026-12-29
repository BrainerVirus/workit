#!/usr/bin/env node
// Node 24+ conformance and latency harness for `crates/wk-wasm` (#1254 Slice 9).
// Verifies the release `.wasm` artifact through `packages/workit-core/src/core/wk-wasm.ts`
// against all four shared fixtures (prefilter, shell-words, delivery-verbs, raw-git).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { loadWkWasmFromFile } from "../../../packages/workit-core/src/core/wk-wasm.ts";
import { segmentsOf } from "../../../packages/workit-core/src/hooks/shell-words.ts";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const wasmPath =
  process.argv[2] ??
  process.env.WORKIT_WASM_PATH ??
  path.join(repoRoot, "target/wasm32-unknown-unknown/release/wk_wasm.wasm");

const readFixture = (name) =>
  JSON.parse(readFileSync(path.join(repoRoot, "test/fixtures", name), "utf8"));

const wasm = loadWkWasmFromFile(wasmPath);

const prefilterFixture = readFixture("hook-prefilter.json");
let prefilterChecks = 0;

for (const item of prefilterFixture.namesYtrack) {
  const res = wasm.judge(item.text);
  assert.equal(res.namesYtrack, item.expected, `namesYtrack: ${item.name}`);
  prefilterChecks++;
}

for (const item of prefilterFixture.mayRunUserOnly) {
  const res = wasm.judge(item.text);
  assert.equal(res.mayRunUserOnly, item.expected, `mayRunUserOnly: ${item.name}`);
  prefilterChecks++;
}

for (const item of prefilterFixture.maybeHeavy) {
  if ((item.patterns ?? []).length > 0) continue;
  const res = wasm.judge(item.command);
  assert.equal(res.maybeHeavyWord, item.expected, `maybeHeavy: ${item.name}`);
  prefilterChecks++;
}

for (const item of prefilterFixture.deniedUnjudged) {
  const toolName = item.kind === "shell" ? "Bash" : item.kind === "write" ? "Write" : item.text;
  const toolInput =
    item.kind === "shell"
      ? { command: item.text }
      : item.kind === "write"
        ? { file_path: item.text }
        : {};
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput,
    ...(item.agentType ? { agent_type: item.agentType } : {}),
  });
  const res = wasm.prefilter(payload, { host: "claude-code", late: true });
  assert.equal(
    res.decision === "late-deny",
    item.expected,
    `deniedUnjudged: ${item.name} (${res.decision})`,
  );
  prefilterChecks++;
}

const deliveryFixture = readFixture("delivery-verbs.json");
for (const item of deliveryFixture.cases) {
  const res = wasm.judge(item.command, { dialect: item.dialect });
  if (item.dialect === "posix") {
    assert.equal(res.allowedWorkit, item.allowed, `delivery allowed: ${item.name}`);
  }
  assert.equal(res.bypassFlag !== null, item.bypass, `delivery bypass: ${item.name}`);
  assert.deepEqual(res.userOnly, item.userOnly, `delivery userOnly: ${item.name}`);
  assert.equal(res.scriptDepthExceeded, item.depthError, `delivery depthError: ${item.name}`);
  if (!item.depthError) {
    assert.deepEqual(res.asked, item.asked, `delivery asked: ${item.name}`);
  }
}

const rawGitFixture = readFixture("raw-git.json");
for (const item of rawGitFixture.cases) {
  const res = wasm.judge(item.command, { dialect: item.dialect, home: "/home/tester" });
  if (item.analysisError) {
    assert.equal(typeof res.rawAnalysisError, "string", `raw-git analysisError: ${item.name}`);
    continue;
  }
  assert.equal(res.rawAnalysisError, null, `raw-git no error: ${item.name}`);
  assert.deepEqual(res.rawInvocations, item.invocations, `raw-git invocations: ${item.name}`);
  assert.deepEqual(res.rawActions, item.actions, `raw-git actions: ${item.name}`);
}

const shellFixture = readFixture("shell-words.json");
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sliceUtf8 = (bytes, [start, end]) => decoder.decode(bytes.subarray(start, end));

for (const item of shellFixture.segments) {
  const dialect = item.dialect ?? "posix";
  const spans = Boolean(item.spans);
  const wasmSegs = wasm.words(item.command, {
    dialect,
    spans,
    ...(item.budget !== undefined ? { budget: item.budget } : {}),
  });
  const tsSegs = segmentsOf(item.command, dialect, {
    spans,
    ...(item.budget !== undefined ? { budget: item.budget } : {}),
  });
  assert.equal(wasmSegs.length, tsSegs.length, `shell-words count: ${item.name}`);
  const bytes = encoder.encode(item.command);
  for (let i = 0; i < tsSegs.length; i++) {
    assert.deepEqual(wasmSegs[i].words, tsSegs[i].words, `shell-words words[${i}]: ${item.name}`);
    assert.deepEqual(
      wasmSegs[i].redirects,
      tsSegs[i].redirects,
      `shell-words redirects[${i}]: ${item.name}`,
    );
    assert.equal(wasmSegs[i].group, tsSegs[i].group, `shell-words group[${i}]: ${item.name}`);
    assert.equal(wasmSegs[i].pipe, tsSegs[i].pipe, `shell-words pipe[${i}]: ${item.name}`);
    assert.equal(
      wasmSegs[i].conditional,
      tsSegs[i].conditional,
      `shell-words conditional[${i}]: ${item.name}`,
    );
    assert.deepEqual(wasmSegs[i].stdin, tsSegs[i].stdin, `shell-words stdin[${i}]: ${item.name}`);
    assert.deepEqual(
      wasmSegs[i].expands,
      tsSegs[i].expands,
      `shell-words expands[${i}]: ${item.name}`,
    );
    assert.equal(
      Boolean(wasmSegs[i].unanalyzable),
      Boolean(tsSegs[i].unanalyzable),
      `shell-words unanalyzable[${i}]: ${item.name}`,
    );
    if (spans && tsSegs[i].spans) {
      const wasmSlices = (wasmSegs[i].spans ?? []).map((s) => sliceUtf8(bytes, s));
      const tsSlices = tsSegs[i].spans.map(([a, b]) => item.command.slice(a, b));
      assert.deepEqual(wasmSlices, tsSlices, `shell-words span slices[${i}]: ${item.name}`);
    }
  }
}

const capped = wasm.judge("git push origin main", { maxBytes: 4 });
assert.equal(capped.error, "input exceeds byte limit");
const badUtf8 = wasm.judge(new Uint8Array([0xff, 0xfe]));
assert.equal(badUtf8.error, "invalid UTF-8 input");
const prevGen = wasm.instanceGeneration;
wasm.reinstantiate();
assert.equal(wasm.instanceGeneration, prevGen + 1);
assert.equal(
  wasm.prefilter(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls -la" },
    }),
  ).decision,
  "fast-allow",
);

// 6. Latency benchmark on ordinary commands (warm p50 target <= 0.5 ms per #1254 Design)
const samplePayload = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "ls -la src/ && wc -l README.md" },
});
for (let i = 0; i < 50; i++) wasm.prefilter(samplePayload);
const timings = [];
for (let i = 0; i < 200; i++) {
  const t0 = performance.now();
  const r = wasm.prefilter(samplePayload);
  timings.push(performance.now() - t0);
  assert.equal(r.decision, "fast-allow");
}
timings.sort((a, b) => a - b);
const p50 = timings[Math.floor(timings.length * 0.5)];
const p95 = timings[Math.floor(timings.length * 0.95)];

wasm.dispose();
process.stdout.write(
  `${JSON.stringify({
    wasmPath,
    prefilterChecks,
    deliveryCases: deliveryFixture.cases.length,
    rawGitCases: rawGitFixture.cases.length,
    shellWordCases: shellFixture.segments.length,
    p50Ms: Number(p50.toFixed(4)),
    p95Ms: Number(p95.toFixed(4)),
  })}\n`,
);
