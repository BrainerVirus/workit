// The field as a page of this machine, for hosts without one of their own
// (docs/specs/secret-field.md). It listens on the loopback address for one
// question, its address works once, and the server ends with the answer.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SecretQuestions } from "./questions";

const BODY = 16_384;
const escape = (text: string): string =>
  text.replace(/[&<>"']/gu, (sign) => `&#${sign.codePointAt(0)};`);

const STYLE = `:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:12vh auto;padding:0 1.5rem}
h1{font-size:1.25rem;margin:0 0 .25rem}p{margin:.25rem 0 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:8px;padding:.75rem;font:14px/1.5 ui-monospace,monospace}
input{font:inherit;width:100%;box-sizing:border-box;padding:.5rem .75rem;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 40%,transparent)}
div{display:flex;gap:.75rem;margin-top:1rem}button{font:inherit;flex:1;padding:.5rem;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 40%,transparent)}small{opacity:.75}`;

const page = (nonce: string, body: string): string =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Workit</title><style nonce="${nonce}">${STYLE}</style><body>${body}</body></html>`;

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
export const openSecretPage = (questions: SecretQuestions, id: string): Promise<SecretPage> =>
  new Promise((resolve, reject) => {
    const path = `/${randomBytes(32).toString("base64url")}`;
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
      response.end(page(nonce, body));
    };
    const server = createServer(async (request, response) => {
      // Another name for this address is a page elsewhere that was pointed here.
      if (request.headers.host !== host || request.url !== path)
        return send(response, 404, "<h1>Nothing here</h1>");
      if (request.method === "GET") {
        const question = questions.take(id);
        if (!question)
          return send(
            response,
            410,
            "<h1>This question is over, or was opened elsewhere</h1><p>If you did not open it, decline in the chat: the command does not run without your answer.</p>",
          );
        const { name, why, asker, command, cwd, key } = question;
        return send(
          response,
          200,
          `<h1>${escape(name)}</h1><p>${escape(why)}<br><small>${escape(asker)}</small></p>
<p>Only this command gets it, once, in <code>${escape(cwd)}</code>:</p><pre>${escape(command)}</pre>
<form method="post" autocomplete="off"><input type="hidden" name="key" value="${key}">
<input type="password" name="value" aria-label="${escape(name)}" autocomplete="off" autofocus>
<div><button name="do" value="run">Run it</button><button name="do" value="decline">Decline</button></div></form>
<p><small>The agent and the chat never get what you type.</small></p>`,
        );
      }
      if (request.method !== "POST" || request.headers.origin !== `http://${host}`)
        return send(response, 405, "<h1>Nothing here</h1>");
      const fields = new URLSearchParams((await read(request)) ?? "");
      const run = fields.get("do") === "run" && fields.get("value");
      const reached = questions.answer(id, fields.get("key") ?? "", run || undefined);
      send(
        response,
        reached ? 200 : 410,
        !reached
          ? "<h1>Too late: this question is over</h1><p>The command did not run.</p>"
          : run
            ? "<h1>Sent to the command</h1><p>You can close this page.</p>"
            : "<h1>Declined</h1><p>The command does not run. You can close this page.</p>",
      );
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve({ url: `http://${host}${path}`, close: () => void server.close() });
    });
  });
