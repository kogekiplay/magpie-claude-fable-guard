import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readGatewaySnapshot } from "./gateway.mjs";
import { normalizeOptions, planReconcile } from "./rules.mjs";

const packageName = "magpie-claude-fable-guard";

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function fileFingerprint(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected a regular configuration file");
    return [stat.dev, stat.ino, stat.mtimeNs, stat.size].join(":");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function readJsonFile(path) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new Error("Expected a regular configuration file");
    const source = readFileSync(file, "utf8");
    try {
      return JSON.parse(source);
    } catch {
      throw new Error("Invalid configuration JSON");
    }
  } finally {
    closeSync(file);
  }
}

function stageJson(path, data, mode = 0o600) {
  const temp = path + ".tmp-" + process.pid + "-" + randomUUID();
  const file = openSync(temp, "wx", mode);
  try {
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
    return temp;
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  } finally {
    closeSync(file);
  }
}

export function writeJsonAtomic(path, data, mode = 0o600) {
  const temp = stageJson(path, data, mode);
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function sameDirectory(spec, pluginDir) {
  if (resolve(spec) === resolve(pluginDir)) return true;
  try {
    return realpathSync(spec) === realpathSync(pluginDir);
  } catch {
    return false;
  }
}

function refersToPackage(value, name) {
  if (typeof value !== "string") return false;
  const spec = value.trim().split("#", 1)[0];
  const github = spec.match(/^(?:github:|(?:git\+)?https:\/\/github\.com\/)[^/]+\/([^/]+)\/?$/i);
  if (github) return github[1].replace(/\.git$/, "") === name;
  const npm = spec.replace(/^npm:/, "").replace(/^@[^/]+\//, "");
  return npm === name || npm.startsWith(name + "@");
}

export function readPluginRegistration(registryPath, pluginDir, name = packageName) {
  try {
    const registry = readJsonFile(registryPath);
    if (registry?.plugins === null) return { status: "disabled", options: {} };
    if (!Array.isArray(registry?.plugins)) return { status: "unknown" };
    const entry = registry.plugins.find((item) => {
      const spec = item?.spec;
      if (typeof spec === "string" && isAbsolute(spec) && sameDirectory(spec, pluginDir)) return true;
      return refersToPackage(spec, name) || refersToPackage(item?.name, name)
        || (name === packageName && item?.name === "Claude Fable Guard");
    });
    if (!entry && registry.plugins.some((item) =>
      typeof item?.spec !== "string" && typeof item?.name !== "string")) {
      return { status: "unknown" };
    }
    if (!entry || entry.off === true) return { status: "disabled", options: {} };
    if (entry.options != null && !isRecord(entry.options)) return { status: "unknown" };
    return { status: "enabled", options: entry.options ?? {} };
  } catch {
    return { status: "unknown" };
  }
}

export function readState(statePath) {
  if (fileFingerprint(statePath) === null) return { managed: {} };
  const state = readJsonFile(statePath);
  if (!isRecord(state?.managed) || (state.provider !== undefined && typeof state.provider !== "string")) {
    throw new Error("Invalid guard state");
  }
  for (const item of Object.values(state.managed)) {
    if (!Array.isArray(item?.written) || !item.written.length
      || !item.written.every((model) => typeof model === "string")) {
      throw new Error("Invalid guard state");
    }
  }
  return state;
}

export function writeState(statePath, state) {
  if (Object.keys(state.managed).length) writeJsonAtomic(statePath, state);
  else rmSync(statePath, { force: true });
}

function capture({ directory, pluginDir, initialOptions, forceRestore }) {
  const registryPath = join(directory, "plugins.json");
  let registryVersion;
  let registration;
  if (forceRestore) {
    registration = { status: "disabled", options: {} };
  } else {
    try {
      registryVersion = fileFingerprint(registryPath);
    } catch {
      return { status: "unknown" };
    }
    registration = readPluginRegistration(registryPath, pluginDir);
    if (registration.status === "unknown") return registration;
  }

  const providersPath = join(directory, "providers.json");
  const statePath = join(directory, "claude-fable-guard.state.json");
  const providersVersion = fileFingerprint(providersPath);
  const stateVersion = fileFingerprint(statePath);
  const providersDoc = providersVersion === null ? {} : readJsonFile(providersPath);
  if (!isRecord(providersDoc) || (providersDoc.providers != null && !Array.isArray(providersDoc.providers))) {
    throw new Error("Invalid providers document");
  }

  return {
    status: registration.status,
    options: normalizeOptions({ ...initialOptions, ...registration.options }),
    state: readState(statePath),
    statePath,
    providersDoc,
    providersPath,
    configIsCurrent: () => fileFingerprint(providersPath) === providersVersion
      && (forceRestore || fileFingerprint(registryPath) === registryVersion),
    stateIsCurrent: () => fileFingerprint(statePath) === stateVersion,
  };
}

function commit(snapshot, plan) {
  const { statePath, providersPath, state, providersDoc, configIsCurrent, stateIsCurrent } = snapshot;
  // Serialize the short, synchronous commit across overlapping CLI and host runs.
  const lock = statePath + ".lock";
  let handle;
  try {
    handle = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }

  let temp;
  try {
    if (plan.providersDoc !== providersDoc) temp = stageJson(providersPath, plan.providersDoc);
    if (!configIsCurrent() || !stateIsCurrent()) return false;
    writeState(statePath, plan.state);
    if (!temp) return true;

    // If publication loses a race or fails, undo only our ownership change.
    let published = false;
    try {
      if (!configIsCurrent()) return false;
      renameSync(temp, providersPath);
      published = true;
      return true;
    } finally {
      if (!published) writeState(statePath, state);
    }
  } finally {
    closeSync(handle);
    rmSync(lock, { force: true });
    if (temp) rmSync(temp, { force: true });
  }
}

function applySnapshot(snapshot, gateway, dryRun) {
  const { options, state, providersDoc, status, configIsCurrent, stateIsCurrent } = snapshot;
  if (!configIsCurrent() || !stateIsCurrent()) return { status: "retry" };
  const plan = planReconcile({
    options, state, providersDoc, enabled: status === "enabled",
    accounts: gateway?.accounts, exposedModels: gateway?.exposedModels,
  });
  if (plan.changed && !dryRun && !commit(snapshot, plan)) return { status: "retry" };
  return {
    status: plan.changed ? "changed" : "unchanged",
    registration: status,
    changed: plan.changed,
    dryRun,
    summary: plan.summary,
    pollIntervalMs: options.pollIntervalMs,
  };
}

// The exit event cannot wait for promises or a final gateway request.
export function restoreIfDisabled(input) {
  const snapshot = capture(input);
  if (snapshot.status === "disabled") return applySnapshot(snapshot, null, false);
  return { status: snapshot.status };
}

export async function reconcileOnce({
  directory, pluginDir, addr, initialOptions, dryRun = false, forceRestore = false,
  fetcher = readGatewaySnapshot,
}) {
  const snapshot = capture({ directory, pluginDir, initialOptions, forceRestore });
  if (snapshot.status === "unknown") return { status: "unknown" };
  let gateway;
  if (snapshot.status === "enabled") {
    gateway = await fetcher({ addr, provider: snapshot.options.provider });
  }
  return applySnapshot(snapshot, gateway, dryRun);
}
