// Opens the page of a question in the person's browser, or says that this
// session has none: over SSH and without a display nobody would see it.
import { spawn } from "node:child_process";

const openerOf = (env: NodeJS.ProcessEnv): readonly string[] | null => {
  if (env.SSH_CONNECTION || env.SSH_TTY) return null;
  if (process.platform === "darwin") return ["open"];
  if (process.platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler"];
  return env.DISPLAY || env.WAYLAND_DISPLAY ? ["xdg-open"] : null;
};

export const openInBrowser = (url: string, env: NodeJS.ProcessEnv): Promise<boolean> =>
  new Promise((resolve) => {
    const opener = openerOf(env);
    if (!opener) return resolve(false);
    const [program, ...args] = opener;
    const child = spawn(program, [...args, url], { env, detached: true, stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("spawn", () => resolve(true));
    child.unref();
  });
