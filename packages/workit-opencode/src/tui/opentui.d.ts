/** The terminal app gives its plugins its own copy: the part of it that the secret field draws with. */
declare module "@opentui/core" {
  type Options = Readonly<Record<string, unknown>>;
  export class TextRenderable {
    constructor(renderer: unknown, options: Options);
    content: string;
  }
  export class BoxRenderable {
    constructor(renderer: unknown, options: Options);
    add(child: TextRenderable): void;
  }
}
