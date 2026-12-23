// Which lines of a file changed, from its two texts (Myers' O(ND) diff over
// whole lines). The risk signals (signals.ts) read only these lines. Past the
// bounds below every line between the common head and tail counts as changed:
// over-counting is the safe direction.

export type ChangedLines = {
  /** 1-based lines of the old text that are gone. */
  removed: number[];
  /** 1-based lines of the new text that are new. */
  added: number[];
};

/** Edits after which the search stops and the whole middle counts as changed. */
const MAX_EDITS = 1500;

const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index + 1);

/** The changed lines between `before` and `after`, each already split into lines. */
export function changedLines(before: readonly string[], after: readonly string[]): ChangedLines {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > head && newEnd > head && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const n = oldEnd - head;
  const m = newEnd - head;
  const everything = { removed: range(head, oldEnd), added: range(head, newEnd) };
  if (n === 0 || m === 0) return everything;

  const limit = Math.min(n + m, MAX_EDITS);
  const offset = limit + 1;
  const furthest = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let edits = 0; edits <= limit; edits += 1) {
    trace.push(furthest.slice(offset - edits - 1, offset + edits + 2));
    for (let k = -edits; k <= edits; k += 2) {
      const down =
        k === -edits || (k !== edits && furthest[offset + k - 1] < furthest[offset + k + 1]);
      let x = down ? furthest[offset + k + 1] : furthest[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && before[head + x] === after[head + y]) {
        x += 1;
        y += 1;
      }
      furthest[offset + k] = x;
      if (x >= n && y >= m) return walkBack(trace, { n, m, head });
    }
  }
  return everything;
}

/** Follow the saved rounds from the end to the start, collecting each edit. */
function walkBack(
  trace: readonly Int32Array[],
  size: { n: number; m: number; head: number },
): ChangedLines {
  const removed: number[] = [];
  const added: number[] = [];
  let x = size.n;
  let y = size.m;
  for (let edits = trace.length - 1; edits > 0; edits -= 1) {
    const round = trace[edits];
    const at = (k: number): number => round[k + edits + 1];
    const k = x - y;
    const down = k === -edits || (k !== edits && at(k - 1) < at(k + 1));
    const previous = down ? k + 1 : k - 1;
    x = at(previous);
    y = x - previous;
    if (down) added.push(size.head + y + 1);
    else removed.push(size.head + x + 1);
  }
  return { removed: removed.toReversed(), added: added.toReversed() };
}
