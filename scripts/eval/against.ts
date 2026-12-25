// What an A/B run shows (`run.ts --against <checkout>`): pairs of runs of the
// same case on the same model, one per build, and how large a loss they could
// still hide. No model is called here; docs/agents/eval.md.

/** One case run on both builds: A is the `--against` checkout, B the one the runner is in. */
export type Pair = { case: string; run: number; model: string; a: boolean; b: boolean };

export type PairStats = {
  pairs: number;
  a: number;
  b: number;
  onlyA: number;
  onlyB: number;
  /** B's pass rate less A's, in points. */
  difference: number;
  /** The loss of B, in points, that these pairs cannot rule out (0: none). */
  hidden: number;
};

const Z95 = 1.96;

/**
 * The 95% interval of a paired difference with the Laplace adjustment of
 * Bonett and Price (2012): it stays honest with few pairs and with none that
 * differ, where the plain interval would claim no loss at all.
 */
export const pairStats = (pairs: Pair[]): PairStats => {
  const count = (keep: (pair: Pair) => boolean): number => pairs.filter(keep).length;
  const n = pairs.length;
  const onlyA = count((pair) => pair.a && !pair.b);
  const onlyB = count((pair) => pair.b && !pair.a);
  const lost = (onlyA + 1) / (n + 2);
  const won = (onlyB + 1) / (n + 2);
  const error = Math.sqrt((lost + won - (won - lost) ** 2) / (n + 2));
  return {
    pairs: n,
    a: count((pair) => pair.a),
    b: count((pair) => pair.b),
    onlyA,
    onlyB,
    difference: n === 0 ? 0 : (100 * (onlyB - onlyA)) / n,
    hidden: Math.min(100, Math.max(0, 100 * (lost - won + Z95 * error))),
  };
};

const statsLine = (label: string, stats: PairStats): string =>
  `${label}: ${stats.pairs} pair(s); A passed ${stats.a}, B passed ${stats.b}; only A ${stats.onlyA}, only B ${stats.onlyB}; B - A ${stats.difference >= 0 ? "+" : ""}${stats.difference.toFixed(1)} points; a loss of up to ${stats.hidden.toFixed(1)} points could still hide (95%)`;

/** The summary: one line per model, and one over all when more than one ran. */
export const pairLines = (pairs: Pair[]): string[] => {
  if (pairs.length === 0) return ["no pair was graded on both builds: this shows nothing"];
  const models = [...new Set(pairs.map((pair) => pair.model))];
  return [
    ...models.map((model) =>
      statsLine(model, pairStats(pairs.filter((pair) => pair.model === model))),
    ),
    ...(models.length > 1 ? [statsLine("all models", pairStats(pairs))] : []),
  ];
};
