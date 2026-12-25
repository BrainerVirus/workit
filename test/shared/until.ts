/**
 * Waits for `condition`. It has no deadline of its own: the test's budget ends
 * one that never comes, so a busy machine only makes the wait longer.
 */
export const until = async (condition: () => boolean): Promise<void> => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
};
