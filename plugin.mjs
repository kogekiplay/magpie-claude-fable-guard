import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOptions } from "./lib/rules.mjs";
import { readPluginRegistration, reconcileOnce, restoreIfDisabled } from "./lib/store.mjs";

const entryPath = fileURLToPath(import.meta.url);
const pluginDir = dirname(entryPath);

export default function ClaudeFableGuard(input = {}, initialOptions = {}) {
  startGuard({ directory: input?.directory || process.cwd(), initialOptions });
  return {};
}

export function startGuard({ directory, initialOptions = {}, addr = process.env.MAGPIE_ADDR }) {
  const config = { directory, pluginDir, initialOptions, addr };
  let inFlight = false;
  let rerun = false;
  let stopped = false;
  let interval;
  let intervalMs;
  let reported = false;

  function schedule(ms) {
    if (stopped || ms === intervalMs) return;
    if (interval) clearInterval(interval);
    intervalMs = ms;
    interval = setInterval(tick, ms);
    interval.unref();
  }

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const result = await reconcileOnce(config);
      if (result.pollIntervalMs) schedule(result.pollIntervalMs);
      reported = false;
    } catch {
      const registration = readPluginRegistration(join(directory, "plugins.json"), pluginDir);
      if (registration.status === "enabled") {
        schedule(normalizeOptions({ ...initialOptions, ...registration.options }).pollIntervalMs);
      }
      if (!reported) console.error("Claude Fable Guard could not synchronize the local model lists.");
      reported = true;
    } finally {
      inFlight = false;
      if (rerun) {
        rerun = false;
        void tick();
      }
    }
  }

  // A sign-in can arrive after the current poll read the old account list.
  // Keep one follow-up for these events, but skip overlapping timer ticks.
  function trigger() {
    if (inFlight) rerun = true;
    else void tick();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    process.removeListener("exit", stop);
    try {
      restoreIfDisabled(config);
    } catch {
      console.error("Claude Fable Guard could not restore the local model lists.");
    }
  }

  schedule(normalizeOptions(initialOptions).pollIntervalMs);
  void tick();
  process.once("exit", stop);
  return { trigger, stop };
}

function cliOptions(args) {
  const [command, ...flags] = args;
  if (!["status", "sync", "restore"].includes(command)) return;
  const options = {
    pluginDir,
    directory: process.cwd(),
    addr: process.env.MAGPIE_ADDR,
    dryRun: command === "status",
    forceRestore: command === "restore",
  };
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--dry-run" && command === "sync") {
      options.dryRun = true;
      continue;
    }
    const value = flags[++i];
    if (!value || value.startsWith("--")) return;
    if (flag === "--dir") options.directory = resolve(value);
    else if (flag === "--addr" && command !== "restore") options.addr = value;
    else return;
  }
  return options;
}

if (import.meta.main || entryPath === resolve(process.argv[1] || "")) {
  const options = cliOptions(process.argv.slice(2));
  if (!options) {
    console.error("Usage: plugin.mjs status [--dir path] [--addr host:port]\n"
      + "       plugin.mjs sync [--dir path] [--addr host:port] [--dry-run]\n"
      + "       plugin.mjs restore [--dir path]");
    process.exitCode = 2;
  } else {
    try {
      const result = await reconcileOnce(options);
      console.log(JSON.stringify(result));
      if (result.status === "unknown" || result.status === "retry") process.exitCode = 1;
    } catch {
      console.error("Claude Fable Guard could not read the gateway or synchronize the local configuration.");
      process.exitCode = 1;
    }
  }
}
