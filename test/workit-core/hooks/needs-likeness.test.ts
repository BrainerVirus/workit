// Open items in one list: each cut one still shows the words in which it differs.
import { expect, test } from "bun:test";
import { cutApart } from "@/packages/workit-core/src/hooks/needs-likeness";

test("Given long texts that differ only near the end, When they are cut, Then the part that differs can be read at every length", () => {
  const job = (rest: string) =>
    `Cleanup: should the nightly job that runs against the shared store of the harbor remove every single row that is older than the time that we agreed, which is ${rest}`;
  for (const max of [160, 90, 53, 40]) {
    const cut = cutApart([job("30 days?"), job("90 days?"), "Which font?"], max);
    expect(cut[0], `${max}`).toMatch(/^Cleanup.*… .*30 days\?$/u);
    expect(cut[1], `${max}`).toMatch(/^Cleanup.*… .*90 days\?$/u);
    expect(cut[2]).toBe("Which font?");
    for (const text of cut) expect(Array.from(text).length).toBeLessThanOrEqual(max);
    // Three, each with another place in which it differs.
    const three = cutApart([job("30 days?"), job("90 days?"), job("30 weeks, or more?")], max);
    expect(new Set(three).size, three.join("\n")).toBe(3);
    expect(three[2]).toContain("weeks");
  }
  // What differs in the start already, or fits, is cut as ever.
  expect(cutApart([`A ${"b ".repeat(40)}`, `C ${"b ".repeat(40)}`], 20)[0]).toMatch(/^A b b.*…$/u);
  expect(cutApart(["Same", "Same"], 40)).toEqual(["Same", "Same"]);
});
