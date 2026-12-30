export const DEFAULT_OPTIONS = Object.freeze({
  provider: "claude",
  modelPatterns: Object.freeze(["fable"]),
  excludePlans: Object.freeze(["pro"]),
  requireFableWindow: false,
  excludeAccounts: Object.freeze([]),
  allowAccounts: Object.freeze([]),
  pollIntervalMs: 15000,
});

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function keyOf(value) {
  return trimmed(value).toLowerCase();
}

export function normalizeOptions(raw = {}) {
  const options = raw ?? {};
  function list(name, normalize = keyOf) {
    const values = Array.isArray(options[name]) ? options[name] : DEFAULT_OPTIONS[name];
    return [...new Set(values.map(normalize).filter(Boolean))];
  }

  const interval = options.pollIntervalMs;
  return {
    provider: trimmed(options.provider) || DEFAULT_OPTIONS.provider,
    modelPatterns: list("modelPatterns", trimmed),
    excludePlans: list("excludePlans"),
    requireFableWindow: options.requireFableWindow === true,
    excludeAccounts: list("excludeAccounts"),
    allowAccounts: list("allowAccounts"),
    pollIntervalMs: Number.isFinite(interval)
      ? Math.max(2000, Math.min(300000, Math.trunc(interval)))
      : DEFAULT_OPTIONS.pollIntervalMs,
  };
}

export function compilePattern(pattern) {
  const text = trimmed(pattern);
  const end = text.lastIndexOf("/");
  if (text.startsWith("/") && end > 0) {
    try {
      const regex = new RegExp(text.slice(1, end), text.slice(end + 1));
      return (value) => {
        regex.lastIndex = 0;
        return typeof value === "string" && regex.test(value);
      };
    } catch {
      // Treat malformed regular expressions exactly like other literal strings.
    }
  }
  const literal = text.toLowerCase();
  return (value) => literal.length > 0 && keyOf(value).includes(literal);
}

function matches(value, patterns) {
  return Array.isArray(patterns) && patterns.some((pattern) => {
    const test = typeof pattern === "function" ? pattern : compilePattern(pattern);
    return test(value);
  });
}

export function isGuardedModel(modelId, patterns = DEFAULT_OPTIONS.modelPatterns) {
  const id = trimmed(modelId);
  return !!id && matches(id.slice(id.indexOf("/") + 1), patterns);
}

export function hasMatchingWindow(windows, patterns = DEFAULT_OPTIONS.modelPatterns) {
  return Array.isArray(windows) && windows.some((window) =>
    typeof window?.name === "string" && matches(window.name, patterns));
}

function excluded(account, options) {
  const user = keyOf(account?.user);
  if (options.allowAccounts.includes(user)) return false;
  if (options.excludeAccounts.includes(user)) return true;
  if (options.excludePlans.includes(keyOf(account?.plan))) return true;
  return options.requireFableWindow && Array.isArray(account?.windows)
    && !hasMatchingWindow(account.windows, options.modelPatterns);
}

export function shouldExcludeAccount(account, options) {
  return excluded(account, normalizeOptions(options));
}

function modelList(models, provider) {
  const ids = new Set();
  for (const model of models) {
    const id = trimmed(model);
    const slash = id.indexOf("/");
    if (slash !== -1 && id.slice(0, slash) !== provider) continue;
    const bare = id.slice(slash + 1).trim();
    if (bare) ids.add(bare);
  }
  return [...ids];
}

function sameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((id) => left.has(id));
}

function sameList(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((id, i) => id === b[i]);
}

function entries(map) {
  if (map == null) return new Map();
  if (typeof map !== "object" || Array.isArray(map)) throw new Error("Invalid account map");
  return new Map(Object.entries(map));
}

// The journal can span a provider switch. If the earlier provider still
// has restricted accounts, the normal planner will finish restoring it first.
export function recoverOwnership(doc, previous, next, defaultProvider) {
  const managed = new Map();
  const yielded = new Set();
  let provider;
  for (const candidate of [previous, next]) {
    const id = candidate.provider || defaultProvider;
    if (provider && provider !== id) continue;
    const row = doc.providers?.find((item) => item?.id === id);
    const models = entries(row?.accountModels);
    for (const [key, record] of Object.entries(candidate.managed)) {
      if (managed.has(key) || !sameSet(models.get(key), record.written)) continue;
      provider = id;
      managed.set(key, record);
    }
  }
  provider ??= next.provider || defaultProvider;
  for (const candidate of [previous, next]) {
    if ((candidate.provider || defaultProvider) !== provider) continue;
    for (const key of candidate.yielded ?? []) {
      if (!managed.has(key)) yielded.add(key);
    }
  }
  // An unmatched, previously published list was edited or cleared. A key
  // appearing only in the staged state may never have been published.
  if ((previous.provider || defaultProvider) === provider) {
    for (const key of Object.keys(previous.managed)) {
      if (!managed.has(key)) yielded.add(key);
    }
  }
  return { provider, managed: Object.fromEntries(managed), yielded: [...yielded] };
}

function replaceMap(provider, field, values) {
  if (values.size) provider[field] = Object.fromEntries(values);
  else delete provider[field];
}

function reconcileProvider({ doc, provider, managed, yielded, targets, allowed, seen, summary, updatedAt }) {
  const providers = doc.providers ?? [];
  const index = providers.findIndex((row) => row?.id === provider);
  const current = providers[index] ?? { id: provider };
  const models = entries(current.accountModels);
  const sightings = entries(current.accountModelsSeen);
  let edited = false;

  // Only visit known quota rows when enabled. Missing rows can be transient.
  for (const [key, exclude] of targets) {
    const owned = managed.get(key);
    const existing = models.get(key);
    if (owned) {
      if (!sameSet(existing, owned.written) && !(allowed.length && sameSet(existing, allowed))) {
        managed.delete(key);
        yielded.add(key);
        summary.yielded++;
        continue;
      }
      if (!exclude) {
        models.delete(key);
        sightings.delete(key);
        managed.delete(key);
        summary.restored++;
        edited = true;
        continue;
      }
    } else {
      if (!exclude) continue;
      if (yielded.has(key) || (models.has(key) && !(Array.isArray(existing) && existing.length === 0))) {
        summary.skippedManual++;
        continue;
      }
    }

    const upToDate = sameList(existing, allowed) && sameList(sightings.get(key), seen);
    if (upToDate && sameList(owned?.written, allowed) && sameList(owned?.seen, seen)) continue;
    if (!upToDate) {
      models.set(key, allowed);
      sightings.set(key, seen);
      edited = true;
    }
    managed.set(key, { written: allowed, seen, updatedAt });
    if (owned) summary.updated++;
    else summary.adopted++;
  }

  if (!edited) return doc;
  const next = { ...current };
  replaceMap(next, "accountModels", models);
  replaceMap(next, "accountModelsSeen", sightings);
  const rows = [...providers];
  if (index === -1) rows.push(next);
  else rows[index] = next;
  return { ...doc, providers: rows };
}

export function planReconcile({
  providersDoc = {}, accounts = [], exposedModels = [], state = { managed: {} },
  options, enabled = true, updatedAt = new Date().toISOString(),
}) {
  const rules = normalizeOptions(options);
  rules.modelPatterns = rules.modelPatterns.map(compilePattern);
  const managed = entries(state.managed);
  const yielded = new Set(state.yielded ?? []);
  const summary = {
    adopted: 0, updated: 0, restored: 0, yielded: 0, skippedManual: 0, managed: managed.size,
  };
  const unchanged = { changed: false, providersDoc, state, summary };
  const seen = enabled ? modelList(exposedModels, rules.provider) : [];
  const allowed = seen.filter((id) => !isGuardedModel(id, rules.modelPatterns));
  const previous = state.provider || rules.provider;
  const clearYielded = (!enabled || previous !== rules.provider) && yielded.size > 0;
  if (enabled && (!allowed.length || allowed.length === seen.length)) {
    if (!clearYielded) return unchanged;
    return { ...unchanged, changed: true, state: { ...state, yielded: [] } };
  }

  let doc = providersDoc;
  // Restore against the provider that was actually written, even after uninstall.
  if (!enabled || previous !== rules.provider) {
    const targets = new Map();
    for (const key of managed.keys()) targets.set(key, false);
    doc = reconcileProvider({
      doc, provider: previous, managed, yielded, targets, allowed: [], seen: [], summary, updatedAt,
    });
    yielded.clear();
  }

  if (enabled) {
    const targets = new Map();
    for (const account of accounts) {
      if (account?.provider && account.provider !== rules.provider) continue;
      const key = keyOf(account?.user);
      if (key) targets.set(key, excluded(account, rules));
    }
    doc = reconcileProvider({
      doc, provider: rules.provider, managed, yielded, targets, allowed, seen, summary, updatedAt,
    });
  }

  if (!(clearYielded || summary.adopted || summary.updated || summary.restored || summary.yielded)) {
    return unchanged;
  }
  summary.managed = managed.size;
  return {
    changed: true,
    providersDoc: doc,
    state: { provider: rules.provider, managed: Object.fromEntries(managed), yielded: [...yielded] },
    summary,
  };
}
