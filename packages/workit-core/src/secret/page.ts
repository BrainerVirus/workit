// The field as a page of this machine, for hosts without one of their own
// (docs/specs/secret-field.md). It listens on the loopback address for one
// question, its address works once, and the server ends with the answer.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretQuestions } from "./questions";
import { languageOf, secretEnds, secretWords } from "./words";

const BODY = 16_384;
const escape = (text: string): string =>
  text.replace(/[&<>"']/gu, (sign) => `&#${sign.codePointAt(0)};`);

const STYLE = `:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:12vh auto;padding:0 1.5rem}
h1{font-size:1.25rem;margin:0 0 .25rem}p{margin:.25rem 0 .75rem}pre{margin:0 0 .5rem;max-height:45vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:8px;padding:.75rem;font:14px/1.5 ui-monospace,monospace}
input{font:inherit;width:100%;box-sizing:border-box;padding:.5rem .75rem;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 40%,transparent)}
div{display:flex;gap:.75rem;margin-top:1rem}button{font:inherit;flex:1;padding:.5rem;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 40%,transparent)}small{opacity:.75}`;

const page = (nonce: string, language: string, body: string): string =>
  `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Workit</title><style nonce="${nonce}">${STYLE}</style><body>${body}</body></html>`;

const read = async (request: IncomingMessage): Promise<string | null> => {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > BODY) return null;
  }
  return text;
};

export type SecretPage = { url: string; close: () => void };

/** The page of one question. `close` ends it, also in the middle of an answer. */
export const openSecretPage = (
  questions: SecretQuestions,
  id: string,
  locale = "en",
): Promise<SecretPage> =>
  new Promise((resolve, reject) => {
    const path = `/${randomBytes(32).toString("base64url")}`;
    const ends = secretEnds(locale);
    let host = "";
    const send = (response: ServerResponse, status: number, body: string): void => {
      const nonce = randomBytes(16).toString("base64");
      response.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // `no-referrer` would make the form's own Origin "null".
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "cross-origin-opener-policy": "same-origin",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        connection: "close",
      });
      response.end(page(nonce, languageOf(locale), body));
    };
    const end = (response: ServerResponse, status: number, kind: keyof typeof ends): void => {
      const [heading, line] = ends[kind];
      send(response, status, `<h1>${heading}</h1><p>${line}</p>`);
    };
    const server = createServer(async (request, response) => {
      // Another name for this address is a page elsewhere that was pointed here.
      if (request.headers.host !== host || request.url !== path)
        return send(response, 404, "<h1>Nothing here</h1>");
      if (request.method === "GET") {
        const question = questions.take(id);
        if (!question) return end(response, 410, "over");
        const words = secretWords(question, locale);
        const [name, asker, why, only, place, promise, placeholder] = [
          words.name,
          words.asker,
          words.why,
          words.only,
          words.place,
          words.promise,
          words.placeholder,
        ].map(escape);
        return send(
          response,
          200,
          `<h1>${name}</h1><p><small>${asker}</small></p><p>${why}</p>
<p><small>${only}</small></p><pre>${escape(question.command)}</pre><p><small>${place}</small></p>
<form method="post" autocomplete="off"><input type="hidden" name="key" value="${question.key}">
<input type="password" name="value" aria-label="${name}" placeholder="${placeholder}" autocomplete="off" autofocus>
<p><small>${promise}</small></p>
<div><button name="do" value="run">${words.run}</button><button name="do" value="decline">${words.decline}</button></div></form>`,
        );
      }
      if (request.method !== "POST" || request.headers.origin !== `http://${host}`)
        return send(response, 405, "<h1>Nothing here</h1>");
      const fields = new URLSearchParams((await read(request)) ?? "");
      const run = fields.get("do") === "run" && fields.get("value");
      const reached = questions.answer(id, fields.get("key") ?? "", run || undefined);
      if (!reached) return end(response, 410, "late");
      end(response, 200, run ? "sent" : "declined");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve({ url: `http://${host}${path}`, close: () => void server.close() });
    });
  });
