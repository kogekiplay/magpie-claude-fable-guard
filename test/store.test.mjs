import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  fileFingerprint, readJsonFile, readPluginRegistration, readState, reconcileOnce,
  restoreIfDisabled, writeJsonAtomic, writeState,
} from "../lib/store.mjs";

const name = "magpie-claude-fable-guard";
const enabled = { plugins: [{ spec: name }] };
const snapshot = {
  accounts: [{ user: "Account", plan: "PRO" }],
  exposedModels: ["opus", "fable-1"],
};

function scenario(title, run) {
  test(title, async () => {
    const directory = mkdtempSync(join(tmpdir(), "guard-store-"));
    try {
      const pluginDir = join(directory, "checkout");
      const registry = join(directory, "plugins.json");
      const providers = join(directory, "providers.json");
      const state = join(directory, "claude-fable-guard.state.json");
      const input = { directory, pluginDir };
      const sync = (options) => reconcileOnce({ ...input, fetcher: async () => snapshot, ...options });
      mkdirSync(pluginDir);
      writeJsonAtomic(registry, enabled);
      await run({ directory, pluginDir, registry, providers, state, input, sync });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

scenario("registry recognizes local real paths, GitHub pins, npm versions, scopes and names",
  ({ directory, pluginDir, registry }) => {
    const alias = join(directory, "alias");
    symlinkSync(pluginDir, alias);
    const options = { excludePlans: ["team"] };
    const registration = () => readPluginRegistration(registry, pluginDir, name);
    for (const spec of [
      alias, pluginDir + "/.", name, name + "@0.1.0", "@scope/" + name + "@latest",
      "npm:" + name, "github:kogekiplay/" + name + "#v0.1.0",
      "git+https://github.com/kogekiplay/" + name + ".git#main",
    ]) {
      writeJsonAtomic(registry, { plugins: [{ spec, options }] });
      assert.deepEqual(registration(), { status: "enabled", options }, spec);
    }
    writeJsonAtomic(registry, { plugins: [{ name, options }] });
    assert.deepEqual(registration(), { status: "enabled", options });
    writeJsonAtomic(registry, { plugins: [{ name: "Claude Fable Guard", options }] });
    assert.deepEqual(registration(), { status: "enabled", options });
    for (const plugins of [
      [], null, [{ spec: pluginDir, off: true, options }],
      [{ spec: name + "-extra" }], [{ spec: "github:someone/not-" + name }],
      [{ spec: join(directory, name) }],
    ]) {
      writeJsonAtomic(registry, { plugins });
      assert.deepEqual(registration(), { status: "disabled", options: {} });
    }
  });

scenario("invalid, missing and unreadable registries freeze sync and exit restore",
  async ({ registry, providers, state, input, sync }) => {
    await sync();
    const before = [providers, state].map(fileFingerprint);
    let called = false;
    const fetcher = () => { called = true; };
    for (const content of [null, "{", "{}", "null", '{"plugins":"bad"}', '{"plugins":[{}]}']) {
      if (content === null) rmSync(registry);
      else writeFileSync(registry, content);
      assert.deepEqual(await sync({ fetcher }), { status: "unknown" });
      assert.deepEqual(restoreIfDisabled(input), { status: "unknown" });
      assert.deepEqual([providers, state].map(fileFingerprint), before);
    }
    assert.equal(called, false);
  });

scenario("atomic JSON and state writes replace private files and clean temporary files",
  ({ directory, providers, state }) => {
    assert.equal(fileFingerprint(state), null);
    assert.deepEqual(readState(state), { managed: {} });
    writeJsonAtomic(providers, { data: 1 });
    const before = fileFingerprint(providers);
    assert.match(before, /^\d+:\d+:\d+:\d+$/);
    writeJsonAtomic(providers, { data: 2 });
    assert.notEqual(fileFingerprint(providers), before);
    assert.deepEqual(readJsonFile(providers), { data: 2 });
    assert.equal(statSync(providers).mode & 0o777, 0o600);
    const managed = { user: { written: ["opus"], seen: ["opus", "fable"], updatedAt: "now" } };
    writeState(state, { managed });
    assert.deepEqual(readState(state), { managed });
    assert.equal(statSync(state).mode & 0o777, 0o600);
    writeState(state, { managed: {} });
    assert.equal(existsSync(state), false);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.throws(() => writeJsonAtomic(providers, cyclic));
    assert.deepEqual(readJsonFile(providers), { data: 2 });
    assert.equal(readdirSync(directory).some((file) => file.includes(".tmp-")), false);
  });

scenario("dry run is read-only, sync is idempotent, results exclude unrelated provider data",
  async ({ providers, registry, state, sync }) => {
    const doc = { providers: [{ id: "other", arbitrary: "private-field" }], routing: "reserve" };
    writeJsonAtomic(providers, doc);
    const version = fileFingerprint(providers);
    const preview = await sync({ dryRun: true });
    assert.equal(preview.changed, true);
    assert.equal(existsSync(state), false);
    assert.equal(fileFingerprint(providers), version);
    const result = await sync();
    assert.equal(result.status, "changed");
    assert.equal(result.summary.managed, 1);
    assert.equal(JSON.stringify(result).includes("private-field"), false);
    assert.deepEqual(readJsonFile(providers).providers[0], doc.providers[0]);
    const before = [providers, state, registry].map(fileFingerprint);
    assert.equal((await sync()).status, "unchanged");
    assert.deepEqual([providers, state, registry].map(fileFingerprint), before);
  });

scenario("registry options override initial settings and pass the selected provider to the gateway",
  async ({ providers, registry, sync }) => {
    writeJsonAtomic(registry, { plugins: [{ spec: name, options: { provider: "local", pollIntervalMs: 1 } }] });
    const result = await sync({
      addr: "localhost:1234", initialOptions: { provider: "other", excludePlans: ["custom"] },
      fetcher: async (request) => {
        assert.deepEqual(request, { provider: "local", addr: "localhost:1234" });
        return { ...snapshot, accounts: [{ user: "a", plan: "CUSTOM" }] };
      },
    });
    assert.equal(result.pollIntervalMs, 2000);
    assert.equal(readJsonFile(providers).providers[0].id, "local");
  });

scenario("disabled or removed entries restore without a gateway, including synchronous exit",
  async ({ registry, providers, state, input, sync }) => {
    const fetcher = () => assert.fail("restore should be offline");
    await sync();
    assert.equal(restoreIfDisabled(input).status, "enabled");
    writeJsonAtomic(registry, { plugins: [{ spec: name, off: true }] });
    assert.equal((await sync({ fetcher, dryRun: true })).summary.restored, 1);
    assert.equal(existsSync(state), true);
    assert.equal((await sync({ fetcher })).summary.restored, 1);
    assert.equal(existsSync(state), false);
    writeJsonAtomic(registry, enabled);
    await sync();
    writeJsonAtomic(registry, { plugins: [] });
    assert.equal(restoreIfDisabled(input).summary.restored, 1);
    assert.deepEqual(readJsonFile(providers), { providers: [{ id: "claude" }] });
    assert.equal(existsSync(state), false);
  });

scenario("force restore works offline with a missing registration, including custom providers",
  async ({ registry, providers, state, sync }) => {
    await sync({ initialOptions: { provider: "custom" } });
    rmSync(registry);
    const restored = await sync({ forceRestore: true, fetcher: () => assert.fail("unexpected gateway") });
    assert.equal(restored.summary.restored, 1);
    assert.deepEqual(readJsonFile(providers), { providers: [{ id: "custom" }] });
    assert.equal(existsSync(state), false);
  });

scenario("yielding to a manual list leaves the providers file byte-for-byte untouched",
  async ({ providers, state, sync }) => {
    await sync();
    const doc = readJsonFile(providers);
    doc.providers[0].accountModels.account = ["custom"];
    writeFileSync(providers, JSON.stringify(doc));
    const before = fileFingerprint(providers);
    const result = await sync();
    assert.equal(result.summary.yielded, 1);
    assert.equal(fileFingerprint(providers), before);
    assert.equal(existsSync(state), false);
    assert.equal((await sync()).summary.skippedManual, 1);
  });

scenario("concurrent provider, registry and state edits abort publication and permit retry",
  async ({ providers, registry, state, sync }) => {
    for (const [path, value] of [
      [providers, { providers: [], other: "gui" }],
      [registry, { ...enabled, concurrent: true }],
      [state, { managed: {} }],
    ]) {
      const result = await sync({ fetcher: async () => {
        writeJsonAtomic(path, value);
        return snapshot;
      } });
      assert.deepEqual(result, { status: "retry" });
      assert.deepEqual(readJsonFile(path), value);
      assert.equal(readJsonFile(providers).providers.length, 0);
    }
    assert.equal((await sync()).summary.adopted, 1);
    assert.equal(readJsonFile(providers).other, "gui");
  });

scenario("a competing commit or a late stale fetch cannot clobber a newer sync",
  async ({ directory, providers, state, sync }) => {
    const lock = state + ".lock";
    writeFileSync(lock, "");
    assert.deepEqual(await sync(), { status: "retry" });
    assert.equal(existsSync(providers), false);
    assert.equal(existsSync(state), false);
    rmSync(lock);
    const stale = await sync({ fetcher: async () => {
      await sync();
      return { ...snapshot, exposedModels: ["outdated", "fable"] };
    } });
    assert.deepEqual(stale, { status: "retry" });
    assert.deepEqual(readJsonFile(providers).providers[0].accountModels.account, ["opus"]);
    assert.equal(readdirSync(directory).some((file) => file.endsWith(".lock")), false);
  });

scenario("failed requests, malformed data and symlinks leave existing files intact",
  async ({ directory, providers, registry, state, sync }) => {
    await assert.rejects(sync({ fetcher: async () => { throw new Error("offline"); } }), /offline/);
    assert.equal(existsSync(providers), false);
    assert.equal(existsSync(state), false);
    const other = join(directory, "other.json");
    writeJsonAtomic(other, { providers: [], value: "private" });
    for (const file of [providers, state]) {
      writeFileSync(file, "{private");
      await assert.rejects(sync(), (error) => !error.message.includes("private"));
      assert.equal(readFileSync(file, "utf8"), "{private");
      writeJsonAtomic(file, { providers: "wrong" });
      await assert.rejects(sync());
      rmSync(file);
      symlinkSync(other, file);
      await assert.rejects(sync());
      rmSync(file);
    }
    rmSync(registry);
    symlinkSync(other, registry);
    assert.deepEqual(await sync(), { status: "unknown" });
    assert.deepEqual(readJsonFile(other), { providers: [], value: "private" });
  });
