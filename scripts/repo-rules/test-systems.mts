// On which systems each test of a file can run, read from its gates: `test.if(…)`,
// `runIf`, `skipIf`, `todoIf`, `e ? test : test.skip`, an `if` around the test and
// an early `return` in it. For the repo rule `test-on-its-system` (plugin.mts).
import type { SystemLeg } from "../system-tests.ts";
import { type Node, type Visitor, child, children, name } from "./ast.mts";

type Systems = ReadonlySet<string>;
/** The systems on which an expression can be truthy, and those on which it can be falsy. */
type Truth = { yes: Systems; no: Systems };
type Consts = ReadonlyMap<string, Node | null>;

const LEG_OF: Readonly<Record<string, SystemLeg>> = { win32: "windows", darwin: "macos" };
const ALL: Systems = new Set(["win32", "darwin", "linux"]);
const NONE: Systems = new Set();
const UNKNOWN: Truth = { yes: ALL, no: ALL };

const both = (a: Systems, b: Systems): Systems => new Set([...a].filter((one) => b.has(one)));
const either = (a: Systems, b: Systems): Systems => new Set([...a, ...b]);
const without = (a: Systems): Systems => new Set([...ALL].filter((one) => !a.has(one)));
const isOn = (systems: Systems): Truth => ({ yes: both(ALL, systems), no: without(systems) });

/** The CI legs of a set of systems without Linux; none for a set that Linux is in. */
export const onlyOn = (systems: Systems): SystemLeg[] =>
  systems.has("linux") ? [] : [...systems].map((system) => LEG_OF[system]);

/** `node` without a type assertion, and a same-file `const` as its initializer. */
const resolve = (node: Node | null, consts: Consts, depth = 0): Node | null => {
  if (node === null || depth > 16) return null;
  if (/^(?:TSAs|TSSatisfies|TSNonNull|Parenthesized)Expression$/u.test(node.type))
    return resolve(child(node, "expression"), consts, depth + 1);
  const init = node.type === "Identifier" ? consts.get(String(node.name)) : undefined;
  return init ? resolve(init, consts, depth + 1) : node;
};

const isPlatform = (node: Node | null): boolean =>
  node?.type === "MemberExpression" &&
  name(child(node, "object")) === "process" &&
  name(child(node, "property")) === "platform";

const truth = (raw: Node | null, consts: Consts, depth = 0): Truth => {
  const node = resolve(raw, consts);
  if (node === null || depth > 16) return UNKNOWN;
  const of = (key: string): Truth => truth(child(node, key), consts, depth + 1);
  switch (node.type) {
    case "Literal":
      return node.value ? { yes: ALL, no: NONE } : { yes: NONE, no: ALL };
    case "UnaryExpression": {
      const { yes, no } = of("argument");
      return node.operator === "!" ? { yes: no, no: yes } : UNKNOWN;
    }
    case "LogicalExpression": {
      const [left, right] = [of("left"), of("right")];
      if (node.operator === "&&")
        return { yes: both(left.yes, right.yes), no: either(left.no, right.no) };
      if (node.operator === "||")
        return { yes: either(left.yes, right.yes), no: both(left.no, right.no) };
      return UNKNOWN;
    }
    case "BinaryExpression": {
      const sides = [child(node, "left"), child(node, "right")].map((side) =>
        resolve(side, consts),
      );
      const system = sides.find((side) => side?.type === "Literal")?.value;
      if (typeof system !== "string" || !sides.some(isPlatform)) return UNKNOWN;
      const { yes, no } = isOn(new Set([system]));
      if (/^===?$/u.test(String(node.operator))) return { yes, no };
      return /^!==?$/u.test(String(node.operator)) ? { yes: no, no: yes } : UNKNOWN;
    }
    case "CallExpression": {
      // `["win32", "darwin"].includes(process.platform)`
      const callee = child(node, "callee");
      const list = resolve(callee && child(callee, "object"), consts);
      if (
        list?.type !== "ArrayExpression" ||
        name(callee && child(callee, "property")) !== "includes" ||
        !isPlatform(resolve(children(node, "arguments")[0] ?? null, consts))
      )
        return UNKNOWN;
      const items = children(list, "elements");
      return items.every((item) => item.type === "Literal")
        ? isOn(new Set(items.map((item) => String(item.value))))
        : UNKNOWN;
    }
    default:
      return UNKNOWN;
  }
};

const TEST = /^(?:test|it|describe)$/u;
const GATE = /^(?:if|runIf|skipIf|todoIf)$/u;
const TABLE = /^(?:each|for)$/u;

/** Where the tests made by a test function run (`test`, `test.skipIf(…)`, `e ? test : test.skip`); null for any other function. */
const maker = (raw: Node | null, consts: Consts, depth = 0): Systems | null => {
  const node = resolve(raw, consts);
  if (node === null || depth > 16) return null;
  const next = (key: string, from: Node = node) => maker(child(from, key), consts, depth + 1);
  switch (node.type) {
    case "Identifier":
      return TEST.test(String(node.name)) ? ALL : null;
    case "MemberExpression": {
      const property = name(child(node, "property")) ?? "";
      if (GATE.test(property) || TABLE.test(property)) return null;
      const made = next("object");
      return made && /^(?:skip|todo)$/u.test(property) ? NONE : made;
    }
    case "CallExpression": {
      const callee = child(node, "callee");
      if (callee?.type !== "MemberExpression") return null;
      const property = name(child(callee, "property")) ?? "";
      const made = next("object", callee);
      if (made === null || TABLE.test(property)) return made;
      if (!GATE.test(property)) return null;
      const { yes, no } = truth(children(node, "arguments")[0] ?? null, consts);
      return both(made, /^(?:if|runIf)$/u.test(property) ? yes : no);
    }
    case "ConditionalExpression": {
      const [then, otherwise] = [next("consequent"), next("alternate")];
      if (then === null || otherwise === null) return null;
      const { yes, no } = truth(child(node, "test"), consts);
      return either(both(yes, then), both(no, otherwise));
    }
    default:
      return null;
  }
};

/** A bare `return`, alone or first in a block: a test that checks something before it runs there too. */
const returns = (statement: Node | null): boolean =>
  statement?.type === "BlockStatement"
    ? returns(children(statement, "body")[0] ?? null)
    : statement?.type === "ReturnStatement" && child(statement, "argument") === null;

/** The systems on which a test's function gets past the `if (…) return` it starts with. */
const pastReturns = (call: Node, consts: Consts): Systems => {
  const run = children(call, "arguments").find((arg) => /Function/u.test(arg.type));
  const body = run ? child(run, "body") : null;
  let systems = ALL;
  for (const statement of body?.type === "BlockStatement" ? children(body, "body") : []) {
    if (statement.type === "VariableDeclaration") continue;
    // Anything else it does first, it does on every system.
    if (statement.type !== "IfStatement" || !returns(child(statement, "consequent"))) break;
    systems = both(systems, truth(child(statement, "test"), consts).no);
  }
  return systems;
};

/** The names that a parameter declares, taken apart or not. */
const declared = (node: Node | null): string[] => {
  if (node?.type === "Identifier") return [String(node.name)];
  const parts = node && [
    ...["left", "value", "argument"].map((key) => child(node, key)),
    ...["properties", "elements"].flatMap((key) => children(node, key)),
  ];
  return (parts ?? []).flatMap(declared);
};

/** Reports each outermost test or describe with the systems it can run on, once those are fewer than what is around it. */
export const systemsOfTests = (report: (node: Node, systems: Systems) => void): Visitor => {
  const calls: Node[] = [];
  const consts = new Map<string, Node | null>();
  const own = (call: Node): Systems => {
    const made = maker(child(call, "callee"), consts);
    return made ? both(made, pastReturns(call, consts)) : ALL;
  };
  /** Where the code around `node` runs: each `if` and each describe it stands in. */
  const around = (node: Node): Systems => {
    let systems = ALL;
    for (let at = node, up = child(at, "parent"); up; at = up, up = child(at, "parent")) {
      if (up.type === "CallExpression" && child(up, "callee") !== at)
        systems = both(systems, own(up));
      if (up.type !== "IfStatement" || child(up, "test") === at) continue;
      const { yes, no } = truth(child(up, "test"), consts);
      systems = both(systems, child(up, "consequent") === at ? yes : no);
    }
    return systems;
  };
  // A parameter may hide a constant of its name, so that name is read as neither.
  const parameters = (node: Node): void => {
    for (const known of children(node, "params").flatMap(declared)) consts.set(known, null);
  };
  return {
    ArrowFunctionExpression: parameters,
    FunctionExpression: parameters,
    FunctionDeclaration: parameters,
    CallExpression: (call) => void calls.push(call),
    VariableDeclarator(declarator) {
      const id = child(declarator, "id");
      if (id?.type !== "Identifier") return;
      const known = String(id.name);
      const constant = child(declarator, "parent")?.kind === "const";
      // A name declared twice in the file is read as neither.
      consts.set(known, constant && !consts.has(known) ? child(declarator, "init") : null);
    },
    "Program:exit"() {
      const seen = new Set<Node>();
      for (const call of calls) {
        if (maker(child(call, "callee"), consts) === null) continue;
        const outside = around(call);
        // Said once, on the describe around it.
        for (let up = child(call, "parent"); up; up = child(up, "parent"))
          if (seen.has(up)) seen.add(call);
        const systems = both(outside, own(call));
        if (seen.has(call) || systems.size === 0 || systems.has("linux")) continue;
        seen.add(call);
        report(call, systems);
      }
    },
  };
};
