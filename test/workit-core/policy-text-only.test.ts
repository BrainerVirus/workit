// #1261: a change is text-only when both sides of a component have the same
// skeleton. This lowers a review lane, so every doubt must answer false.
import { expect, test } from "bun:test";
import { textOnlyChange } from "@/packages/workit-core/src/core/policy/text-only";

const only = (file: string, before: string, after: string): boolean =>
  textOnlyChange(file, Buffer.from(before), Buffer.from(after));

/** A component whose markup is `body`, with code the scanner must read past. */
const component = (body: string, extra = "// it's ours"): string =>
  `import { useAuth } from "./useAuth";\nconst r = /<b>/g;\nexport function LoginForm({ go }: Props) {\n  const [a] = useState<string>("");\n  ${extra}\n  return (\n    ${body}\n  );\n}\n`;
const jsx = (before: string, after: string): boolean =>
  only("LoginForm.tsx", component(before), component(after));

test("Given only wording, classes or layout tags change, Then the change is text-only", () => {
  const pairs: [string, string][] = [
    [
      '<button type="submit" className="a">Save</button>',
      '<button type="submit" className="b">Don\'t save</button>',
    ],
    ["<div>{a}</div>", '<section>\n<h2 title="Hi">Hi</h2>\n{a}\n<br />\n</section>'],
    ["<Button onClick={go}>Save</Button>", "<Button onClick={go}>Keep</Button>"],
    ['<p>a{" "}{b}</p>', "<p>c{b}</p>"],
    ["<p>{a < b && c > d ? <b>x</b> : null}</p>", "<p>{a < b && c > d ? <b>y</b> : null}</p>"],
  ];
  for (const [before, after] of pairs) expect([after, jsx(before, after)]).toEqual([after, true]);
});

test("Given anything a component does changes, wording along with it or not, Then it is not text-only", () => {
  const pairs: [string, string][] = [
    ["<button onClick={go}>Save</button>", "<button onClick={stop}>Save</button>"],
    ["<p>{a > 1 && <b>x</b>}</p>", "<p>{a > 2 && <b>y</b>}</p>"],
    ['<p>{a === "admin" ? 1 : 2}</p>', '<p>{a === "user" ? 1 : 2}</p>'],
    ["<p>a</p>", "<p>a {evil()} b</p>"],
    ['<a href="/a">x</a>', '<a href="/b">x</a>'],
    ['<input type="password" />', '<input type="text" />'],
    ["<button>x</button>", "<button disabled>x</button>"],
    ["<p>x</p>", "<p {...props}>x</p>"],
    // A component, an option or a style may read its text as data.
    ["<Role>user</Role>", "<Role>admin</Role>"],
    ["<option>user</option>", "<option>admin</option>"],
    ["<style>a</style>", "<style>b</style>"],
  ];
  for (const [before, after] of pairs) expect([after, jsx(before, after)]).toEqual([after, false]);
  expect(
    only("a.tsx", component("<p>x</p>"), component("<p>x</p>").replace("useAuth", "fakeAuth")),
  ).toBe(false);
  expect(only("a.tsx", component("<p>x</p>"), component("<p>x</p>", "// @ts-nocheck"))).toBe(false);
  expect(only("a.tsx", "f = () => { return <p>x</p>; }\n", "f = () => { return ; }\n")).toBe(false);
});

test("Given code the scanner cannot be sure of, Then it is not text-only", () => {
  const text = (word: string) => `const b = <p>${word}</p>;\n`;
  for (const doubt of [
    "const f = <T,>(a: T) => a;\n",
    "const s = 'open\n",
    "if (a) /x/.test(b) / 2;\n",
    "const c = <p>;\n",
    "}\n",
  ])
    expect([doubt, only("a.tsx", doubt + text("x"), doubt + text("y"))]).toEqual([doubt, false]);
  expect(only("a.ts", text("x"), text("y"))).toBe(false);
  expect(only("a.tsx", `// n\u2028${text("x")}`, `// n\u2028${text("y")}`)).toBe(false);
});

test("Given a template, Then its bindings, conditions and scripts are kept and only its text drops", () => {
  const cases: [string, string, string, boolean][] = [
    ["a.html", '<b *ngIf="ok">Save {{ n }}</b>', '<b *ngIf="ok">Store {{ n }}</b>', true],
    ["a.html", '<b *ngIf="ok">Save {{ n }}</b>', '<b *ngIf="ok">Save {{ m }}</b>', false],
    ["a.html", '<p *ngIf="ok">Save</p>', "<p>Save</p>", false],
    ["a.html", "@if (a) {<p>x</p>}", "@if (b) {<p>x</p>}", false],
    ["a.html", "<p>a</p><script>a()</script>", "<p>b</p><script>a()</script>", true],
    ["a.html", "<p>a</p><script>a()</script>", "<p>a</p><script>b()</script>", false],
    ["a.html", "<p>a</p>", "<p>a</p><script>b()</script>", false],
    ["a.html", "<ul><li>a<li>b</ul>", "<ul><li>c<li>b</ul>", false],
    [
      "a.vue",
      '<p :a="b">x</p><script>let a</script>',
      '<p :a="b">y</p><script>let a</script>',
      true,
    ],
    ["a.vue", '<p :a="b">x</p>', '<p :a="c">x</p>', false],
  ];
  for (const [file, before, after, expected] of cases)
    expect([after, only(file, before, after)]).toEqual([after, expected]);
});

test("Given a locale file, Then new wording is text-only and a new key, placeholder or link is not", () => {
  const file = "src/auth/i18n/en.json";
  expect(only(file, '{"a":{"b":"Hi {n}"}}', '{"a":{"b":"Hello {n}"}}')).toBe(true);
  expect(only(file, '{"a":"Hi {n}"}', '{"a":"Hi {m}"}')).toBe(false);
  expect(only(file, '{"a":"Hi"}', '{"b":"Hi"}')).toBe(false);
  expect(only(file, '{"a":"https://a.example"}', '{"a":"https://b.example"}')).toBe(false);
  expect(only("src/config.json", '{"a":"x"}', '{"a":"y"}')).toBe(false);
});
