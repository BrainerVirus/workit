// Did only markup or visible text of a component change (#1261)? Each side is
// reduced to its skeleton: everything the file can do. Visible text, the
// string values of a few inert attributes (`class`, `title`, `aria-*`) and
// plain layout tags that carry nothing else drop out; code, expressions,
// bindings, handlers, comments, components, forms and links stay as written.
// Equal skeletons prove that every changed line is text or layout.
//
// This lowers a lane, so it fails closed: a construct it is not sure of (an
// unclosed tag, a generic it could take for a tag, `{` in template text, an
// unquoted binding) keeps the text or makes the file unreadable, and the lane
// stays what it was.
//
// Read: `.tsx`, `.jsx`, `.html`, `.htm`, `.vue`, and JSON message files in a
// locale folder (same keys, same placeholders, only wording).
import { hasOpaqueLineBreak, textOf } from "./substance";

/** Layout and prose tags: with inert attributes alone they do nothing. */
const LAYOUT = new Set(
  "p span div h1 h2 h3 h4 h5 h6 strong em b i u s small br hr wbr ul ol li dl dt dd section article header footer main aside nav figure figcaption blockquote pre code kbd table thead tbody tfoot tr td th caption sub sup mark abbr address".split(
    " ",
  ),
);
/** Tags that stay in the skeleton but whose own text is only shown. */
const CAPTIONED = new Set(["button", "a", "label", "legend", "summary"]);
/** Components that show their children; any other component may read them as data. */
const CAPTION_COMPONENT =
  /(?:Button|Text|Title|Subtitle|Heading|Label|Link|Typography|Badge|Alert|Message|Tooltip|Paragraph|Description|Caption|Header|Footer|Card|Tab|Chip)$/u;
const VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
/** HTML elements whose body is another language. */
const RAW = new Set(["script", "style"]);
const INERT_ATTRIBUTE = /^(?:class|className|title|alt|placeholder|aria-[a-z]+)$/u;
/** Template syntax inside text or an attribute: Angular, Vue, Svelte, Jinja, ERB, Thymeleaf. */
const TEMPLATED = /[{}@]|<%|%>|\[\[|\$\(/u;

const REGEX_AFTER = "(,=:[!&|?{};+-*%<>~^";
const REGEX_KEYWORD =
  /(?:^|[^\w$.])(?:return|typeof|instanceof|case|do|else|in|of|new|delete|void|throw|yield|await)$/u;
/** Where a `<` can only open JSX (or a generic, which then fails to close). */
const JSX_AFTER = /(?:[(,=:[!&|?{]|=>|(?:^|[^\w$.])(?:return|default|else|yield|case))$/u;

/** The scanner cannot read the file with certainty. */
class Unreadable extends Error {}

class Skeleton {
  readonly parts: string[] = [];
  private at = 0;
  /** The last code characters, comments and spacing left out. */
  private last = "";

  constructor(
    private readonly text: string,
    private readonly jsx: boolean,
  ) {}

  read(): string[] {
    if (this.jsx) this.code(false);
    else this.children(null, true);
    return this.parts;
  }

  private fail(): never {
    throw new Unreadable();
  }

  private keep(chunk: string): void {
    this.parts.push(chunk);
  }

  private keepCode(chunk: string): void {
    this.keep(chunk);
    this.last = `${this.last}${chunk}`.slice(-16);
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    const sticky = new RegExp(pattern.source, `${pattern.flags}y`);
    sticky.lastIndex = this.at;
    return sticky.exec(this.text);
  }

  /** Move past `closer`, returning everything up to and including it. */
  private through(closer: string, from = this.at): string {
    const end = this.text.indexOf(closer, from);
    if (end < 0) this.fail();
    const chunk = this.text.slice(this.at, end + closer.length);
    this.at = end + closer.length;
    return chunk;
  }

  /** JavaScript up to the end of the file, or the `}` that closes a container. */
  private code(contained: boolean): void {
    let depth = 0;
    while (this.at < this.text.length) {
      const char = this.text[this.at];
      const space = this.match(/\s+/u);
      if (space) {
        this.at += space[0].length;
        this.keep(space[0].includes("\n") ? "\n" : " ");
        if (/\w$/u.test(this.last)) this.last += " ";
      } else if (this.text.startsWith("//", this.at)) {
        const line = this.match(/[^\n]*/u)?.[0] ?? "";
        this.at += line.length;
        this.keep(line);
      } else if (this.text.startsWith("/*", this.at)) this.keep(this.through("*/", this.at + 2));
      else if (char === '"' || char === "'") {
        const string = this.match(/"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/u);
        if (!string) this.fail();
        this.at += string[0].length;
        this.keepCode(string[0]);
      } else if (char === "`") this.template();
      else if (char === "/") this.slash();
      else if (char === "<" && JSX_AFTER.test(this.last.trimEnd()) && this.match(/<[A-Za-z>]/u)) {
        // The root is marked: `return <p>x</p>` is not `return`.
        this.keep("<jsx>");
        this.element(true);
        this.keepCode("</jsx>)");
      } else {
        if (char === "{") depth += 1;
        if (char === "}") {
          if (depth === 0) {
            if (contained) return;
            this.fail();
          }
          depth -= 1;
        }
        this.keepCode(char);
        this.at += 1;
      }
    }
    if (contained || depth !== 0) this.fail();
  }

  private template(): void {
    this.at += 1;
    this.keep("`");
    while (this.at < this.text.length) {
      const chunk = this.match(/(?:[^`\\$]|\\[\s\S]|\$(?!\{))+/u);
      if (chunk) {
        this.at += chunk[0].length;
        this.keep(chunk[0]);
      } else if (this.text[this.at] === "`") {
        this.at += 1;
        this.keepCode("`");
        return;
      } else {
        this.at += 2;
        this.keepCode("${");
        this.container();
      }
    }
    this.fail();
  }

  /** Code up to a `}`, which is consumed. */
  private container(): void {
    this.code(true);
    this.at += 1;
    this.keepCode("}");
  }

  /** A division or a regex; one it cannot tell apart with another `/` on the line fails. */
  private slash(): void {
    const before = this.last.trimEnd();
    if (before === "" || REGEX_AFTER.includes(before.at(-1) ?? "") || REGEX_KEYWORD.test(before)) {
      const regex = this.match(/\/(?:[^/\\[\n]|\\[^\n]|\[(?:[^\]\\\n]|\\[^\n])*\])+\/\w*/u);
      if (!regex) this.fail();
      this.at += regex[0].length;
      this.keepCode(regex[0]);
      return;
    }
    if (/[)}]$/u.test(before) && this.match(/\/[^\n]*\//u)) this.fail();
    this.at += 1;
    this.keepCode("/");
  }

  /** One element from its `<`; `shown`: whether text directly around it is only shown. */
  private element(shown: boolean): void {
    this.at += 1;
    const name = this.match(/[A-Za-z][\w.:-]*/u)?.[0] ?? "";
    this.at += name.length;
    if (!name && !(this.jsx && this.text[this.at] === ">")) this.fail();
    const mark = this.parts.length;
    const inert = this.attributes();
    const component = /^[A-Z]|\./u.test(name);
    const tag = component ? name : name.toLowerCase();
    const dropped = inert && (name === "" || LAYOUT.has(tag));
    if (!dropped) this.parts.splice(mark, 0, `<${name}`);
    if (!dropped) this.keep(">");
    if (this.text.startsWith("/>", this.at)) {
      this.at += 2;
      if (!dropped) this.keep("/>");
      return;
    }
    if (this.text[this.at] !== ">") this.fail();
    this.at += 1;
    if (!this.jsx && VOID.has(tag)) return;
    if (!this.jsx && RAW.has(tag)) {
      const close = this.text.slice(this.at).search(new RegExp(`</${tag}\\s*>`, "iu"));
      if (close < 0) this.fail();
      this.keep(this.text.slice(this.at, this.at + close));
      this.at += close;
    } else {
      const own = component ? CAPTION_COMPONENT.test(name) : LAYOUT.has(tag) || CAPTIONED.has(tag);
      this.children(name, name === "" ? shown : own);
    }
    const close = this.match(/<\/\s*([\w.:-]*)\s*>/u);
    if (!close || close[1] !== name) this.fail();
    this.at += close[0].length;
    if (!dropped) this.keep(`</${name}>`);
  }

  /** The attributes up to `>` or `/>`; whether all of them were inert. */
  private attributes(): boolean {
    let inert = true;
    while (true) {
      this.at += this.match(/\s+/u)?.[0].length ?? 0;
      if (this.match(/\/?>/u)) return inert;
      if (this.jsx && this.match(/\{\s*\.\.\./u)) {
        inert = false;
        this.at += 1;
        this.keepCode("{");
        this.container();
        continue;
      }
      const name = this.match(this.jsx ? /[A-Za-z_][\w:-]*/u : /[^\s"'<>/={}]+/u)?.[0];
      // `<T extends X>(` is a generic, never a tag.
      if (!name || name === "extends") this.fail();
      this.at += name.length;
      const equals = this.match(/\s*=\s*/u);
      if (!equals) {
        inert = false;
        this.keep(` ${name}`);
        continue;
      }
      this.at += equals[0].length;
      if (this.jsx && this.text[this.at] === "{") {
        inert = false;
        this.keep(` ${name}=`);
        this.at += 1;
        this.keepCode("{");
        this.container();
        continue;
      }
      const value =
        this.match(/"[^"]*"|'[^']*'/u) ?? (this.jsx ? null : this.match(/[^\s"'=<>`{}]+/u));
      if (!value) this.fail();
      this.at += value[0].length;
      if (INERT_ATTRIBUTE.test(name) && !TEMPLATED.test(value[0])) continue;
      inert = false;
      this.keep(` ${name}=${value[0]}`);
    }
  }

  /** Text, expressions and elements up to the parent's closing tag, or the end for the root. */
  private children(parent: string | null, shown: boolean): void {
    while (this.at < this.text.length) {
      if (this.text.startsWith("</", this.at)) {
        if (parent === null) this.fail();
        return;
      }
      if (!this.jsx && this.text.startsWith("<!--", this.at)) this.keep(this.through("-->"));
      else if (!this.jsx && this.match(/<!doctype\b/iu)) this.keep(this.through(">"));
      else if (this.match(/<[A-Za-z]/u) || (this.jsx && this.text.startsWith("<>", this.at)))
        this.element(shown);
      else if (this.text[this.at] === "<") this.fail();
      else if (this.jsx && this.text[this.at] === "{") {
        const literal = this.match(/\{\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*\}/u);
        if (literal && shown) this.at += literal[0].length;
        else {
          this.at += 1;
          this.keepCode("{");
          this.container();
        }
      } else if (!this.jsx && this.text.startsWith("{{", this.at)) this.keep(this.through("}}"));
      else this.words(shown);
    }
    if (parent !== null) this.fail();
  }

  private words(shown: boolean): void {
    const run = this.match(this.jsx ? /[^<{]+/u : /(?:[^<{]|\{(?!\{))+/u)?.[0];
    if (!run || (this.jsx && /[}>]/u.test(run))) this.fail();
    this.at += run.length;
    if (run.trim() && (!shown || (!this.jsx && TEMPLATED.test(run))))
      this.keep(run.replace(/\s+/gu, " ").trim());
  }
}

function skeletonOf(text: string, jsx: boolean): string | null {
  try {
    return JSON.stringify(new Skeleton(text, jsx).read());
  } catch (error) {
    // Too deeply nested to follow (RangeError) is unreadable too.
    if (error instanceof Unreadable || error instanceof RangeError) return null;
    throw error;
  }
}

const LOCALE_FILE =
  /(?:^|\/)(?:i18n|locales?|langs?|languages?|translations?|messages)\/(?:.+\/)?[^/]+\.json$/iu;

/** What a message holds besides wording: placeholders, tags, nested keys, links. */
const placeholders = (message: string): string =>
  JSON.stringify(message.match(/\{+[^{}]*\}+|%[\w@]|\$t\([^)]*\)|<[^>]*>|\w+:\/\/\S*/gu) ?? []);

/** The same JSON shape, where only the wording of string values differs. */
function sameMessages(before: unknown, after: unknown): boolean {
  if (typeof before === "string" && typeof after === "string")
    return before === after || placeholders(before) === placeholders(after);
  if (typeof before !== "object" || typeof after !== "object" || !before || !after)
    return before === after;
  if (Array.isArray(before) !== Array.isArray(after)) return false;
  const old = Object.entries(before);
  const now = new Map(Object.entries(after));
  return (
    old.length === now.size &&
    old.every(([key, value]) => now.has(key) && sameMessages(value, now.get(key)))
  );
}

/** Whether the change from `before` to `after` of `file` is proven to be markup or text alone. */
export function textOnlyChange(file: string, before: Uint8Array, after: Uint8Array): boolean {
  const component = /\.(?:tsx|jsx|html?|vue)$/iu.test(file);
  if (!component && !LOCALE_FILE.test(file)) return false;
  const old = textOf(before);
  const now = textOf(after);
  if (old === null || now === null) return false;
  if (hasOpaqueLineBreak(old) || hasOpaqueLineBreak(now)) return false;
  if (!component) {
    try {
      return sameMessages(JSON.parse(old), JSON.parse(now));
    } catch {
      return false;
    }
  }
  const jsx = /\.[tj]sx$/iu.test(file);
  const skeleton = skeletonOf(old, jsx);
  return skeleton !== null && skeleton === skeletonOf(now, jsx);
}
