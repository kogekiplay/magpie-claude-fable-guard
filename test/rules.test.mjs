import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  DEFAULT_OPTIONS, compilePattern, hasMatchingWindow, isGuardedModel, normalizeOptions,
  planReconcile, shouldExcludeAccount,
} from "../lib/rules.mjs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const pro = { provider: "claude", user: " Alice ", plan: "Pro" };
const max = { provider: "claude", user: "Bob", plan: "Max" };
const models = ["claude/opus", "claude/fable-1", "sonnet", "opus", "other/small", "", null];
const initial = {
  accounts: [pro, max],
  exposedModels: models,
  providersDoc: { providers: [{ id: "other", custom: true }], strategy: "reserve" },
};

function again({ providersDoc, state }, changes = {}) {
  return planReconcile({ ...initial, providersDoc, state, ...changes });
}

test("the packaged request hook satisfies Magpie GatewayOnly and ships the CLI", () => {
  assert.equal(manifest.magpie.hooks, "./claude-fable-guard.hooks.mjs");
  assert.ok(manifest.files.includes(manifest.magpie.hooks.slice(2)));
  assert.ok(manifest.files.includes("plugin.mjs"));
  assert.equal("main" in manifest, false);
  assert.equal("exports" in manifest, false);
  assert.equal("agent" in manifest.magpie, false);
  const root = readdirSync(new URL("../", import.meta.url));
  assert.deepEqual(root.filter((name) => name.startsWith("index.")), []);
});

test("package defaults match normalized options, including interval bounds and empty lists", () => {
  assert.deepEqual(manifest.magpie.options, DEFAULT_OPTIONS);
  assert.deepEqual(normalizeOptions(null), DEFAULT_OPTIONS);
  assert.deepEqual(normalizeOptions({ pollIntervalMs: NaN, modelPatterns: 12 }), DEFAULT_OPTIONS);
  assert.equal(normalizeOptions({ pollIntervalMs: 0 }).pollIntervalMs, 2000);
  assert.equal(normalizeOptions({ pollIntervalMs: 900000 }).pollIntervalMs, 300000);
  assert.equal(normalizeOptions({ pollIntervalMs: 7000.9 }).pollIntervalMs, 7000);
  assert.deepEqual(normalizeOptions({
    provider: " ", modelPatterns: [], excludePlans: [" Pro ", "pro", "", 3, null],
    allowAccounts: [" ALICE ", "alice"], requireFableWindow: "true",
  }), { ...DEFAULT_OPTIONS, modelPatterns: [], allowAccounts: ["alice"] });
});

test("substring, regex flags, invalid regex fallback and provider stripping", () => {
  assert.equal(isGuardedModel("claude/Claude-FABLE-5-2", ["fable"]), true);
  assert.equal(isGuardedModel("fable/opus", ["fable"]), false);
  assert.equal(isGuardedModel(null), false);
  const match = compilePattern("/^fable-\\d+$/ig");
  assert.ok(isGuardedModel("claude/FABLE-3", [match]));
  assert.ok(isGuardedModel("claude/FABLE-3", [match]));
  assert.equal(match("a-fable-3"), false);
  assert.equal(compilePattern("/FABLE/")("fable"), false);
  assert.ok(compilePattern("/[/i")("model/[/i"));
  assert.ok(compilePattern("/fable/q")("model/FABLE/q"));
  assert.equal(compilePattern(null)("name"), false);
  assert.equal(hasMatchingWindow(null), false);
  assert.ok(hasMatchingWindow([null, { name: "7 days · Fable" }], ["/fable$/i"]));
});

test("explicit account rules, plan rules and optional windows have defined precedence", () => {
  const options = {
    allowAccounts: ["ALICE"], excludeAccounts: ["alice", " BOB "], requireFableWindow: true,
  };
  assert.equal(shouldExcludeAccount({ ...pro, windows: [] }, options), false);
  assert.equal(shouldExcludeAccount({ ...max, windows: [{ name: "Fable" }] }, options), true);
  assert.equal(shouldExcludeAccount({ ...pro, windows: [{ name: "Fable" }] }), true);
  assert.equal(shouldExcludeAccount({ ...max, windows: [] }), false);
  assert.equal(shouldExcludeAccount(max, { requireFableWindow: true }), false);
  assert.equal(shouldExcludeAccount({ ...max, windows: null }, { requireFableWindow: true }), false);
  assert.equal(shouldExcludeAccount({ ...max, windows: [] }, { requireFableWindow: true }), true);
  assert.equal(shouldExcludeAccount({ ...max, windows: [{ name: "7 days · Fable" }] },
    { requireFableWindow: true }), false);
  assert.equal(shouldExcludeAccount({ user: "alice2", plan: "professional" }, options), false);
});

test("adds a minimal provider only when needed and produces stable, bare, ordered model IDs", () => {
  const original = structuredClone(initial);
  const result = planReconcile(initial);
  assert.deepEqual(initial, original);
  assert.equal(result.changed, true);
  assert.equal(result.summary.adopted, 1);
  assert.deepEqual(result.providersDoc, {
    strategy: "reserve",
    providers: [
      { id: "other", custom: true },
      { id: "claude", accountModels: { alice: ["opus", "sonnet"] },
        accountModelsSeen: { alice: ["opus", "fable-1", "sonnet"] } },
    ],
  });
  const record = result.state.managed.alice;
  assert.deepEqual(record.written, ["opus", "sonnet"]);
  assert.deepEqual(record.seen, ["opus", "fable-1", "sonnet"]);
  assert.ok(Number.isFinite(Date.parse(record.updatedAt)));
  assert.equal(again(result).changed, false);
  const noop = planReconcile({ ...initial, accounts: [max, {}, { ...pro, provider: "other" }] });
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.providersDoc, initial.providersDoc);
});

test("new models sync, including guarded additions, and partial quotas preserve missing accounts", () => {
  const existing = planReconcile(initial);
  const prior = structuredClone(existing);
  const newModels = ["opus", "sonnet", "fable-1", "fable-2", "haiku"];
  const missing = again(existing, { accounts: [max], exposedModels: newModels });
  assert.equal(missing.changed, false);
  assert.deepEqual(missing.state, existing.state);
  const synced = again(existing, { exposedModels: newModels });
  assert.equal(synced.summary.updated, 1);
  assert.deepEqual(synced.state.managed.alice.written, ["opus", "sonnet", "haiku"]);
  assert.deepEqual(synced.state.managed.alice.seen, newModels);
  const guardedOnly = again(synced, { exposedModels: [...newModels, "fable-3"] });
  assert.deepEqual(guardedOnly.providersDoc.providers[1].accountModelsSeen.alice, [...newModels, "fable-3"]);
  assert.deepEqual(existing, prior);
});

test("empty, all-guarded or unguarded catalogs freeze ownership, even on an upgrade", () => {
  const existing = planReconcile(initial);
  for (const exposedModels of [[], ["claude/fable"], ["opus"], ["other/fable", "claude/opus"]]) {
    const result = again(existing, { accounts: [{ ...pro, plan: "Team" }], exposedModels });
    assert.equal(result.changed, false);
    assert.deepEqual(result.state, existing.state);
    assert.deepEqual(result.providersDoc, existing.providersDoc);
  }
});

test("nonempty manual lists stay untouched, even if already equal to the target", () => {
  const providersDoc = { providers: [{
    id: "claude", accountModels: { alice: ["opus", "sonnet"], bob: [] },
    accountModelsSeen: { alice: ["opus"] }, extra: "keep",
  }] };
  const result = planReconcile({ ...initial, providersDoc, options: { excludeAccounts: ["Bob"] } });
  assert.equal(result.summary.skippedManual, 1);
  assert.equal(result.summary.adopted, 1);
  assert.deepEqual(Object.keys(result.state.managed), ["bob"]);
  assert.deepEqual(result.providersDoc.providers[0].accountModelsSeen.alice, ["opus"]);
  assert.equal(result.providersDoc.providers[0].extra, "keep");
  assert.deepEqual(providersDoc.providers[0].accountModels.bob, []);
});

test("manual changes yield ownership during sync, upgrade, and disable", () => {
  const existing = planReconcile(initial);
  existing.providersDoc.providers[1].accountModels.alice = ["manually-set"];
  const before = structuredClone(existing);
  for (const change of [{}, { accounts: [{ ...pro, plan: "team" }] }, { enabled: false }]) {
    const result = again(existing, change);
    assert.equal(result.changed, true);
    assert.equal(result.summary.yielded, 1);
    assert.deepEqual(result.state.managed, {});
    assert.deepEqual(result.providersDoc, before.providersDoc);
  }
  assert.deepEqual(existing, before);
  delete existing.providersDoc.providers[1].accountModels.alice;
  assert.equal(again(existing).summary.yielded, 1);
});

test("set equality permits restoration, and a list already at the new target keeps ownership", () => {
  const existing = planReconcile(initial);
  existing.providersDoc.providers[1].accountModels.alice = ["sonnet", "opus"];
  for (const change of [
    { accounts: [{ ...pro, plan: "TEAM" }] },
    { options: { allowAccounts: ["alice"] } },
    { enabled: false, accounts: [], exposedModels: [] },
  ]) {
    const result = again(existing, change);
    assert.equal(result.summary.restored, 1);
    assert.deepEqual(result.providersDoc.providers[1], { id: "claude" });
    assert.deepEqual(result.state.managed, {});
  }
  const newTarget = ["opus", "sonnet", "haiku"];
  existing.providersDoc.providers[1].accountModels.alice = newTarget;
  const result = again(existing, { exposedModels: [...newTarget, "fable"] });
  assert.equal(result.summary.updated, 1);
  assert.deepEqual(result.state.managed.alice.written, newTarget);
});

test("provider migration and disable operate only on the recorded provider", () => {
  const existing = planReconcile(initial);
  const switched = again(existing, {
    accounts: [{ ...pro, provider: "custom" }], exposedModels: ["custom/free", "custom/fable"],
    options: { provider: "custom" },
  });
  assert.equal(switched.summary.restored, 1);
  assert.equal(switched.state.provider, "custom");
  assert.deepEqual(switched.providersDoc.providers[1], { id: "claude" });
  assert.deepEqual(switched.providersDoc.providers[2].accountModels.alice, ["free"]);
  const disabled = again(switched, { enabled: false });
  assert.deepEqual(disabled.providersDoc.providers[2], { id: "custom" });
});

test("account keys with special object names are ordinary data", () => {
  const accounts = ["__proto__", "constructor", "toString"].map((user) => ({ ...pro, user }));
  const result = planReconcile({ ...initial, accounts });
  assert.equal(result.summary.adopted, 3);
  assert.deepEqual(result.providersDoc.providers[1].accountModels.__proto__, ["opus", "sonnet"]);
  assert.deepEqual(Object.keys(result.state.managed), ["__proto__", "constructor", "tostring"]);
  assert.equal(again(result, { enabled: false }).summary.restored, 3);
});

test("both guides cover GitHub installation, routing composition and offline lifecycle", () => {
  for (const path of ["README.md", "README.zh-CN.md"]) {
    const guide = readFileSync(new URL("../" + path, import.meta.url), "utf8");
    for (const phrase of [
      "magpie plugin add 'github:kogekiplay/magpie-claude-fable-guard#v" + manifest.version + "'",
      "onSignIn", "Options",
      "reserve", "ceiling", "moejs", "onAccount", "Bun", "magpie plugin off",
      "magpie plugin rm", "plugin.mjs restore", "60",
    ]) assert.ok(guide.includes(phrase), path + " should cover " + phrase);
    assert.match(guide, /Middleware \/ Request hook|中间件 \/ 请求 Hook/);
    assert.match(guide, /on exit|退出时/);
    assert.match(guide, /offline|离线/);
  }
});
