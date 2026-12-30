import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readGatewaySnapshot } from "./gateway.mjs";
import { normalizeOptions, planReconcile, recoverOwnership } from "./rules.mjs";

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

export function readJsonFile(path, parse = JSON.parse) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new Error("Expected a regular configuration file");
    const source = readFileSync(file, "utf8");
    try {
      return parse(source);
    } catch {
      throw new Error("Invalid configuration JSON");
    }
  } finally {
    closeSync(file);
  }
}

const numberToken = "-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?";
const stringsAndNumbers = new RegExp('"(?:[^"\\\\]|\\\\.)*"|' + numberToken, "g");

// Node 20 lacks JSON.rawJSON. Protect number tokens that would change during
// a round trip, using a private marker for this read and its matching write.
function parseProviders(source) {
  const doc = JSON.parse(source);
  let numberMarker = randomUUID();
  while (source.includes(numberMarker)) numberMarker += "_";
  const protectedSource = source.replace(stringsAndNumbers, (token) => {
    if (token.startsWith('"')) return token;
    const value = Number(token);
    if (Number.isFinite(value) && String(value) === token) return token;
    return JSON.stringify(numberMarker + token);
  });
  if (protectedSource === source) return { providersDoc: doc };
  return { providersDoc: JSON.parse(protectedSource), numberMarker };
}

function stageJson(path, data, mode = 0o600, numberMarker) {
  let json = JSON.stringify(data, null, 2);
  if (numberMarker) {
    const protectedNumber = new RegExp('"' + numberMarker + '(' + numberToken + ')"', "g");
    json = json.replace(protectedNumber, "$1");
  }
  const temp = path + ".tmp-" + process.pid + "-" + randomUUID();
  const file = openSync(temp, "wx", mode);
  try {
    writeFileSync(file, json + "\n");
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
  return validateState(readJsonFile(statePath));
}

function validateState(state) {
  if (!isRecord(state?.managed) || (state.provider !== undefined && typeof state.provider !== "string")) {
    throw new Error("Invalid guard state");
  }
  if (state.yielded !== undefined && (!Array.isArray(state.yielded)
    || !state.yielded.every((key) => typeof key === "string" && key))) {
    throw new Error("Invalid yielded accounts");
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
  if (Object.keys(state.managed).length || state.yielded?.length) writeJsonAtomic(statePath, state);
  else rmSync(statePath, { force: true });
}

function registrationSnapshot({ directory, pluginDir, initialOptions, forceRestore }) {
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
  const statePath = join(directory, "claude-fable-guard.state.json");
  return {
    status: registration.status,
    options: normalizeOptions({ ...initialOptions, ...registration.options }),
    providersPath: join(directory, "providers.json"),
    statePath,
    stateVersion: fileFingerprint(statePath),
    registryIsCurrent: () => forceRestore || fileFingerprint(registryPath) === registryVersion,
  };
}

function snapshotFiles(registration) {
  const { providersPath, statePath } = registration;
  const providersVersion = fileFingerprint(providersPath);
  const { providersDoc, numberMarker } = providersVersion === null
    ? { providersDoc: {} } : readJsonFile(providersPath, parseProviders);
  if (!isRecord(providersDoc) || (providersDoc.providers != null && !Array.isArray(providersDoc.providers))) {
    throw new Error("Invalid providers document");
  }

  const saved = readState(statePath);
  let state = saved;
  if (saved.pending) {
    const { beforeVersion, afterVersion, previous, next } = saved.pending;
    if (providersVersion === afterVersion) state = validateState(next);
    else if (providersVersion === beforeVersion) state = validateState(previous);
    else {
      // A separate writer replaced the file. Older journals can also lack
      // the staged fingerprint, so only claim lists we can still identify.
      state = recoverOwnership(providersDoc, validateState(previous), validateState(next),
        registration.options.provider);
    }
  }
  return {
    ...registration, providersVersion, providersDoc, numberMarker, state,
    recovering: !!saved.pending,
    configIsCurrent: () => registration.registryIsCurrent()
      && fileFingerprint(providersPath) === providersVersion,
  };
}

function staleLock(path, { checkPid = true } = {}) {
  let owner;
  try {
    owner = readJsonFile(path);
  } catch {
    // Old releases used empty lock files. Give recent ones the same grace period.
  }
  const createdAt = typeof owner?.createdAt === "number" ? owner.createdAt : Date.parse(owner?.createdAt);
  const timestamp = Number.isFinite(createdAt) ? createdAt : lstatSync(path).mtimeMs;
  if (Date.now() - timestamp > 60000) return true;
  if (!checkPid || !Number.isSafeInteger(owner?.pid) || owner.pid < 1) return false;
  try {
    process.kill(owner.pid, 0); // POSIX existence check, sends no signal.
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function reclaimLock(temp, path, version) {
  const existing = fileFingerprint(path);
  if (existing === null || !staleLock(path)) return false;
  const reclaimPath = path + ".reclaim-" + existing.replace(/[^a-zA-Z0-9_-]/g, "_");
  const gate = fileFingerprint(reclaimPath);
  if (gate !== null) {
    if (!staleLock(reclaimPath, { checkPid: false }) || fileFingerprint(reclaimPath) !== gate) return false;
    rmSync(reclaimPath, { force: true });
  }

  // Only the winner for this exact stale inode may remove it. A failed
  // link leaves both the other contender's gate and the original lock alone.
  linkSync(temp, reclaimPath);
  try {
    if (fileFingerprint(reclaimPath) !== version || fileFingerprint(path) !== existing) return false;
    rmSync(path);
    linkSync(temp, path);
    return true;
  } finally {
    if (fileFingerprint(reclaimPath) === version) rmSync(reclaimPath, { force: true });
  }
}

function acquireLock(path) {
  // Link a fully written record into place so contenders never read a partial PID.
  const temp = stageJson(path, { pid: process.pid, createdAt: Date.now() });
  try {
    const version = fileFingerprint(temp);
    try {
      linkSync(temp, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!reclaimLock(temp, path, version)) return;
    }
    return {
      held: () => fileFingerprint(path) === version,
      release() {
        if (this.held()) rmSync(path, { force: true });
      },
    };
  } catch (error) {
    if (error.code === "EEXIST" || error.code === "ENOENT") return;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

export function publishChanges(snapshot, plan, lock) {
  const { statePath, stateVersion, providersPath, providersVersion, state, configIsCurrent } = snapshot;
  let temp;
  try {
    if (plan.providersDoc !== snapshot.providersDoc) {
      temp = stageJson(providersPath, plan.providersDoc, 0o600, snapshot.numberMarker);
    }
    if (!lock.held() || fileFingerprint(statePath) !== stateVersion || !configIsCurrent()) return false;
    if (!temp) {
      writeState(statePath, plan.state);
      return true;
    }

    // Retain ownership of every existing list until its removal is visible.
    // The two exact states also cover model updates and provider switches.
    writeState(statePath, {
      ...plan.state,
      managed: { ...state.managed, ...plan.state.managed },
      pending: {
        beforeVersion: providersVersion,
        afterVersion: fileFingerprint(temp),
        previous: state,
        next: plan.state,
      },
    });
    const preparedVersion = fileFingerprint(statePath);
    let published = false;
    try {
      if (!lock.held() || fileFingerprint(statePath) !== preparedVersion || !configIsCurrent()) return false;
      renameSync(temp, providersPath);
      published = true;
    } finally {
      if (lock.held() && fileFingerprint(statePath) === preparedVersion) {
        writeState(statePath, published ? plan.state : state);
      }
    }
    return true;
  } finally {
    if (temp) rmSync(temp, { force: true });
  }
}

function applySnapshot(snapshot, gateway, dryRun, lock) {
  const { options, state, providersDoc, status, configIsCurrent, statePath, stateVersion } = snapshot;
  if (!configIsCurrent() || fileFingerprint(statePath) !== stateVersion) return { status: "retry" };
  const plan = planReconcile({
    options, state, providersDoc, enabled: status === "enabled",
    accounts: gateway?.accounts, exposedModels: gateway?.exposedModels,
  });
  if (!dryRun && (plan.changed || snapshot.recovering) && !publishChanges(snapshot, plan, lock)) {
    return { status: "retry" };
  }
  return {
    status: plan.changed ? "changed" : "unchanged",
    registration: status,
    changed: plan.changed,
    dryRun,
    summary: plan.summary,
    pollIntervalMs: options.pollIntervalMs,
  };
}

function commit(input, initial, gateway) {
  const lock = acquireLock(initial.statePath + ".lock");
  if (!lock) return { status: "retry" };
  try {
    // Never base the write on a providers document read before the HTTP calls.
    const current = registrationSnapshot(input);
    if (current.status === "unknown") return current;
    if (current.status !== initial.status || current.stateVersion !== initial.stateVersion
      || current.options.provider !== initial.options.provider) return { status: "retry" };
    return applySnapshot(snapshotFiles(current), gateway, false, lock);
  } finally {
    lock.release();
  }
}

// Exit callbacks are synchronous. Allow another process a short time to
// finish its local write without waiting on the network or on a JS timer.
export function restoreIfDisabled(input) {
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 5; attempt++) {
    const initial = registrationSnapshot(input);
    if (initial.status !== "disabled") return { status: initial.status };
    const result = commit(input, initial);
    if (result.status !== "retry" || attempt === 4) return result;
    Atomics.wait(delay, 0, 0, 10);
  }
}

export async function reconcileOnce(input) {
  const { addr, dryRun = false, fetcher = readGatewaySnapshot } = input;
  const initial = registrationSnapshot(input);
  if (initial.status === "unknown") return initial;
  let gateway;
  if (initial.status === "enabled") {
    gateway = await fetcher({ addr, provider: initial.options.provider });
  }
  if (dryRun) return applySnapshot(snapshotFiles(initial), gateway, true);
  return commit(input, initial, gateway);
}
