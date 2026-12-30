import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { startGuard } from "./plugin.mjs";

export function resolveConfigDirectory() {
  const cwd = process.cwd();
  if (existsSync(join(cwd, "plugins.json"))) return cwd;
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
}

export function createHooks({ directory, addr = process.env.MAGPIE_ADDR } = {}) {
  let guard;
  let scheduled;

  function start(initialOptions) {
    if (!addr?.trim()) return;
    const configDir = directory ?? resolveConfigDirectory();
    if (existsSync(join(configDir, "plugins.json"))) {
      guard = startGuard({ directory: configDir, addr, initialOptions });
    }
  }

  // Keep even the first registry read and connection setup off the request path.
  function scheduleSync(options) {
    if (scheduled) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (guard) guard.trigger();
      else start(options);
    });
  }

  function onRequest(body, ctx) {
    if (!guard) scheduleSync(ctx?.options);
  }

  function onSignIn(event, ctx) {
    scheduleSync(ctx?.options);
  }

  function stop() {
    clearImmediate(scheduled);
    scheduled = undefined;
    guard?.stop();
    guard = undefined;
  }

  start();
  return { onRequest, onSignIn, stop };
}

export const { onRequest, onSignIn } = createHooks();
