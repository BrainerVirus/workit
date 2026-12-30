// The terminal app says that it shows a session, so that its line comes there too.
import { expect, test } from "bun:test";
import { watchCatchUps } from "@/packages/workit-opencode/src/tui/catch-up";

test("Given a catch-up in the session on the screen, Then the terminal asks for the line; for another session, another event or one that goes away it does not", () => {
  const asked: unknown[] = [];
  let hear: (event: any) => void = () => {};
  const stop = watchCatchUps({
    client: { rpc: () => ({ line: async (...given) => void asked.push(given) }) },
    data: {
      listen: (fn) => {
        hear = fn;
        return () => void (hear = () => {});
      },
    },
    ui: { router: { current: () => ({ sessionID: "ses_a" }) } },
  });
  const type = "rpc.workit-catch-up.changed";
  const location = { directory: "/made/up" };
  const send = (data: object, kind = type) => hear({ details: { type: kind, data, location } });
  send({ session: "ses_a", id: "1" });
  send({ session: "ses_b", id: "2" });
  send({ session: "ses_a" });
  send({ session: "ses_a", id: "3" }, "rpc.workit-secret.asked");
  expect(asked).toEqual([[{ id: "1" }, { location }]]);
  stop();
  send({ session: "ses_a", id: "4" });
  expect(asked).toHaveLength(1);
});
