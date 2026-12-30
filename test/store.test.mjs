import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  fileFingerprint, publishChanges, readJsonFile, readPluginRegistration, readState, reconcileOnce,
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
    assert.deepEqual(readState(state).yielded, ["account"]);
    assert.equal((await sync()).summary.skippedManual, 1);
    delete doc.providers[0].accountModels.account;
    writeJsonAtomic(providers, doc);
    assert.equal((await sync()).summary.skippedManual, 1);
    assert.deepEqual(readJsonFile(providers), doc);
    await sync({ forceRestore: true });
    assert.equal(existsSync(state), false);
  });

scenario("All models persists through fresh reconciles and resets on disable or provider switch",
  async ({ providers, state, registry, sync, input }) => {
    for (const cleared of [[], undefined]) {
      await sync();
      const doc = readJsonFile(providers);
      if (cleared) doc.providers[0].accountModels.account = cleared;
      else delete doc.providers[0].accountModels.account;
      writeJsonAtomic(providers, doc);
      const before = fileFingerprint(providers);
      assert.equal((await sync()).summary.yielded, 1);
      assert.deepEqual(readState(state).yielded, ["account"]);
      const restarted = await reconcileOnce({
        ...input, fetcher: async () => ({ ...snapshot, exposedModels: ["opus", "fable", "haiku"] }),
      });
      assert.equal(restarted.changed, false);
      assert.equal(fileFingerprint(providers), before);
      writeJsonAtomic(registry, { plugins: [] });
      assert.equal(restoreIfDisabled(input).changed, true);
      assert.equal(existsSync(state), false);
      writeJsonAtomic(registry, enabled);
    }
    writeState(state, { provider: "claude", managed: {}, yielded: ["account"] });
    const switched = await sync({ initialOptions: { provider: "other" } });
    assert.equal(switched.summary.adopted, 1);
    assert.deepEqual(readState(state).yielded, []);
  });

scenario("lock-time replan merges GUI edits and applies registry changes made during HTTP",
  async ({ providers, registry, state, sync }) => {
    const result = await sync({ fetcher: async () => {
      assert.equal(existsSync(state + ".lock"), false);
      writeJsonAtomic(providers, { providers: [{ id: "claude", label: "edited" }], other: "gui" });
      writeJsonAtomic(registry, { plugins: [{ spec: name, options: { excludeAccounts: ["extra"] } }] });
      return { ...snapshot, accounts: [...snapshot.accounts, { user: "extra", plan: "max" }] };
    } });
    assert.equal(result.summary.adopted, 2);
    assert.equal(readJsonFile(providers).other, "gui");
    assert.equal(readJsonFile(providers).providers[0].label, "edited");
    const manual = await sync({ fetcher: async () => {
      const doc = readJsonFile(providers);
      delete doc.providers[0].accountModels.account;
      writeJsonAtomic(providers, doc);
      return snapshot;
    } });
    assert.equal(manual.summary.yielded, 1);
    assert.deepEqual(readJsonFile(providers).providers[0].accountModels, { extra: ["opus"] });
  });

scenario("incompatible provider, disabled registration or a newer state require a fresh fetch",
  async ({ providers, registry, state, sync }) => {
    for (const [path, value] of [
      [registry, { plugins: [{ spec: name, options: { provider: "other" } }] }],
      [registry, { plugins: [] }],
      [state, { managed: {}, yielded: ["account"] }],
    ]) {
      writeJsonAtomic(registry, enabled);
      const result = await sync({ fetcher: async () => {
        writeJsonAtomic(path, value);
        return snapshot;
      } });
      assert.deepEqual(result, { status: "retry" });
      assert.deepEqual(readJsonFile(path), value);
      assert.equal(existsSync(providers), false);
    }
    assert.equal((await sync()).summary.skippedManual, 1);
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

scenario("dead and expired lock owners are reclaimed, while recent live owners retain the lock",
  async ({ providers, state, sync }) => {
    const path = state + ".lock";
    const live = { pid: process.pid, createdAt: Date.now() };
    writeJsonAtomic(path, live);
    assert.deepEqual(await sync(), { status: "retry" });
    assert.deepEqual(readJsonFile(path), live);
    assert.equal(existsSync(providers), false);
    for (const owner of [
      { pid: 2147483647, createdAt: Date.now() },
      { pid: process.pid, createdAt: Date.now() - 61000 },
    ]) {
      writeJsonAtomic(path, owner);
      let observed;
      const result = await sync({ fetcher: async () => ({
        get accounts() {
          observed = readJsonFile(path);
          return snapshot.accounts;
        },
        exposedModels: snapshot.exposedModels,
      }) });
      assert.equal(result.summary.managed, 1);
      assert.equal(observed.pid, process.pid);
      assert.ok(Number.isFinite(observed.createdAt));
      assert.equal(existsSync(path), false);
    }
  });

scenario("synchronous exit retries transient contention and bounds persistent waits",
  async ({ registry, state, input, sync }) => {
    const path = state + ".lock";
    await sync();
    writeJsonAtomic(registry, { plugins: [] });
    writeJsonAtomic(path, { pid: process.pid, createdAt: Date.now() });
    let waits = 0;
    const originalWait = Atomics.wait;
    try {
      Atomics.wait = (_buffer, _index, _value, timeout) => {
        assert.ok(timeout > 0 && timeout <= 20);
        waits++;
      };
      assert.deepEqual(restoreIfDisabled(input), { status: "retry" });
      assert.equal(waits, 4);
      assert.equal(existsSync(state), true);
      Atomics.wait = () => rmSync(path);
      assert.equal(restoreIfDisabled(input).summary.restored, 1);
      assert.equal(existsSync(state), false);
    } finally {
      Atomics.wait = originalWait;
    }
  });

scenario("a failed provider rename or a last-moment GUI conflict rolls back the ownership union",
  ({ directory, providers, state }) => {
    const item = { written: ["opus"], seen: ["opus", "fable"], updatedAt: "now" };
    const previous = { managed: { old: item } };
    const next = { managed: { added: item } };
    const doc = { providers: [{ id: "claude", accountModels: { old: ["opus"] } }] };
    writeJsonAtomic(providers, doc);
    writeState(state, previous);
    const lock = { held: () => true };
    const plan = { providersDoc: { providers: [] }, state: next };
    for (const conflict of [true, false]) {
      let checks = 0;
      const input = {
        providersDoc: doc, providersPath: providers, providersVersion: fileFingerprint(providers),
        state: previous, statePath: state, stateVersion: fileFingerprint(state),
        configIsCurrent() {
          if (++checks === 1) return true;
          const union = readState(state);
          assert.deepEqual(union.managed, { old: item, added: item });
          assert.deepEqual(union.pending.previous, previous);
          assert.deepEqual(union.pending.next, next);
          const staged = readdirSync(directory).find((path) => path.startsWith("providers.json.tmp-"));
          assert.equal(union.pending.beforeVersion, fileFingerprint(providers));
          assert.equal(union.pending.afterVersion, fileFingerprint(join(directory, staged)));
          assert.deepEqual(readJsonFile(providers), doc);
          if (conflict) {
            writeJsonAtomic(providers, { ...doc, label: "manual" });
            return false;
          }
          // Simulate a failed rename by removing the staged file.
          rmSync(join(directory, staged));
          return true;
        },
      };
      if (conflict) {
        assert.equal(publishChanges(input, plan, lock), false);
        assert.equal(readJsonFile(providers).label, "manual");
        writeJsonAtomic(providers, doc);
      } else {
        assert.throws(() => publishChanges(input, plan, lock), { code: "ENOENT" });
      }
      assert.equal(checks, 2);
      assert.deepEqual(readState(state), previous);
      assert.equal(readdirSync(directory).some((path) => path.includes(".tmp-")), false);
    }
  });

scenario("restart resolves interrupted restores on either side of the provider rename",
  async ({ providers, state, sync }) => {
    for (const published of [false, true]) {
      await sync();
      const previous = readState(state);
      const next = { provider: "claude", managed: {}, yielded: [] };
      const temp = providers + ".new";
      writeJsonAtomic(temp, { providers: [{ id: "claude" }] });
      const pending = {
        beforeVersion: fileFingerprint(providers), afterVersion: fileFingerprint(temp), previous, next,
      };
      writeState(state, { ...previous, pending });
      if (published) renameSync(temp, providers);
      else rmSync(temp);
      const result = await sync({ forceRestore: true });
      assert.equal(result.summary.restored, published ? 0 : 1);
      assert.equal(existsSync(state), false);
      assert.deepEqual(readJsonFile(providers), { providers: [{ id: "claude" }] });
    }
  });

scenario("large signed JSON integers survive sync and restore as raw tokens, including nested fields",
  async ({ providers, sync }) => {
    const escaped = 'keep "9007199254740993" and \\12345678901234567890';
    const raw = '{"providers":[{"id":"other","quota":9007199254740993},'
      + '{"id":"claude","limit":-9223372036854775808}],'
      + '"nested":[18446744073709551615,"18446744073709551615",9007199254740991,1.35e2],'
      + '"9007199254740993":' + JSON.stringify(escaped) + '}';
    writeFileSync(providers, raw);
    for (const forceRestore of [false, true]) {
      assert.equal((await sync({ forceRestore })).changed, true);
      const source = readFileSync(providers, "utf8");
      assert.match(source, /"quota": 9007199254740993\b/);
      assert.match(source, /"limit": -9223372036854775808\b/);
      assert.match(source, /\[\s*18446744073709551615,\s*"18446744073709551615"/);
      const doc = JSON.parse(source);
      assert.equal(doc["9007199254740993"], escaped);
      assert.equal(doc.nested[2], Number.MAX_SAFE_INTEGER);
      assert.equal(doc.nested[3], 135);
    }
  });

scenario("a GUI write during planning wins the final fingerprint check and is merged on retry",
  async ({ providers, state, sync }) => {
    const edited = { providers: [{ id: "claude", userSetting: "gui" }] };
    const result = await sync({ fetcher: async () => ({
      get accounts() {
        assert.equal(existsSync(state + ".lock"), true);
        writeJsonAtomic(providers, edited);
        return snapshot.accounts;
      },
      exposedModels: snapshot.exposedModels,
    }) });
    assert.deepEqual(result, { status: "retry" });
    assert.deepEqual(readJsonFile(providers), edited);
    assert.equal(existsSync(state), false);
    assert.equal((await sync()).summary.adopted, 1);
    assert.equal(readJsonFile(providers).providers[0].userSetting, "gui");
  });

scenario("an unrelated GUI save after an interrupted restore retains the old restriction for cleanup",
  async ({ providers, state, sync }) => {
    for (const legacy of [false, true]) {
      await sync();
      const previous = readState(state);
      const next = { provider: "claude", managed: {}, yielded: [] };
      const pending = { beforeVersion: fileFingerprint(providers), previous, next };
      if (!legacy) pending.afterVersion = "staged-inode";
      writeState(state, { ...previous, pending });
      const edited = { ...readJsonFile(providers), strategy: "ceiling" };
      writeJsonAtomic(providers, edited);
      assert.notEqual(fileFingerprint(providers), pending.beforeVersion);
      const result = await sync({ forceRestore: true });
      assert.equal(result.summary.restored, 1);
      assert.deepEqual(readJsonFile(providers), { providers: [{ id: "claude" }], strategy: "ceiling" });
      assert.equal(existsSync(state), false);
    }
  });

scenario("an ambiguous journal recovers each matching selection and only non-conflicting yielded keys",
  async ({ providers, state, sync }) => {
    const old = { written: ["opus", "sonnet"], seen: ["opus", "sonnet", "fable"], updatedAt: "old" };
    const updated = { written: ["opus"], seen: ["opus", "fable"], updatedAt: "updated" };
    const previous = {
      provider: "claude", managed: { kept: old, switched: old, manual: old, same: old },
      yielded: ["old-exempt", "added"],
    };
    const next = {
      provider: "claude",
      managed: { switched: updated, added: updated, same: { ...old, updatedAt: "new" } },
      yielded: ["new-exempt", "kept", "old-exempt"],
    };
    const pending = { previous, next, beforeVersion: "before", afterVersion: "after" };
    writeState(state, { ...previous, pending });
    const doc = { providers: [{ id: "claude", accountModels: {
      kept: ["sonnet", "opus"], switched: ["opus"], added: ["opus"],
      same: ["sonnet", "opus"], manual: ["custom"],
    } }] };
    writeJsonAtomic(providers, doc);
    const version = fileFingerprint(providers);
    await sync({ fetcher: async () => ({ ...snapshot, accounts: [] }) });
    assert.equal(fileFingerprint(providers), version);
    assert.deepEqual(readState(state), {
      provider: "claude", managed: { kept: old, switched: updated, added: updated, same: old },
      yielded: ["old-exempt", "new-exempt", "manual"],
    });
    assert.equal((await sync({ forceRestore: true })).summary.restored, 4);
    assert.deepEqual(readJsonFile(providers).providers[0].accountModels, { manual: ["custom"] });
  });

scenario("All models after an interrupted update stays unrestricted without blocking first-time adoption",
  async ({ providers, state, sync }) => {
    await sync();
    const previous = readState(state);
    const update = { written: ["opus", "haiku"], seen: ["opus", "haiku", "fable"], updatedAt: "new" };
    const next = { provider: "claude", managed: { account: update, first: update } };
    const pending = { beforeVersion: fileFingerprint(providers), afterVersion: "staged", previous, next };
    writeState(state, { ...next, pending });

    const doc = readJsonFile(providers);
    delete doc.providers[0].accountModels.account;
    writeJsonAtomic(providers, doc);
    const guiVersion = fileFingerprint(providers);
    for (let poll = 0; poll < 2; poll++) {
      const result = await sync();
      assert.equal(result.summary.skippedManual, 1);
      assert.equal(result.summary.adopted, 0);
      assert.equal(fileFingerprint(providers), guiVersion);
      assert.deepEqual(readState(state), { provider: "claude", managed: {}, yielded: ["account"] });
    }

    const result = await sync({ fetcher: async () => ({
      ...snapshot, accounts: [...snapshot.accounts, { user: "First", plan: "pro" }],
    }) });
    assert.equal(result.summary.adopted, 1);
    assert.deepEqual(readJsonFile(providers).providers[0].accountModels, { first: ["opus"] });
    assert.deepEqual(readState(state).yielded, ["account"]);
  });

scenario("a reclaim gate needs 60 seconds to expire even when its owner is dead",
  async ({ directory, providers, state, sync }) => {
    const lock = state + ".lock";
    const expired = { pid: process.pid, createdAt: Date.now() - 65000 };
    for (const pid of [process.pid, 2147483647]) {
      writeJsonAtomic(lock, expired);
      const lockVersion = fileFingerprint(lock);
      const gate = lock + ".reclaim-" + lockVersion.replace(/[^a-zA-Z0-9_-]/g, "_");
      writeJsonAtomic(gate, { pid, createdAt: Date.now() });
      const gateVersion = fileFingerprint(gate);
      const before = fileFingerprint(providers);
      assert.deepEqual(await sync(), { status: "retry" });
      assert.equal(fileFingerprint(lock), lockVersion);
      assert.equal(fileFingerprint(gate), gateVersion);
      assert.equal(fileFingerprint(providers), before);
      writeJsonAtomic(gate, { pid, createdAt: expired.createdAt });
      const result = await sync();
      assert.equal(result.summary.managed, 1);
      assert.equal(existsSync(lock), false);
      assert.equal(existsSync(gate), false);
      assert.equal(readdirSync(directory).some((file) => file.includes(".tmp-")), false);
    }
  });

scenario("JSON decimals, exponents, overflow, negative zero and numeric strings round-trip exactly",
  async ({ providers, sync }) => {
    const tokens = [
      "-0", "0.00", "-0.00000000000000000000000000001230", "1.2300", "1.2E+009",
      "1e999", "-1e999", "5.01e-999", "9007199254740993.31234567890123456789",
      "1.7976931348623157e+308", "0", "17", "-99", "1e-7",
    ];
    const text = 'quoted "1e999" \\ -0 and 99.000';
    const raw = '{"providers":[],"values":[' + tokens.join(",") + '],"strings":'
      + JSON.stringify([...tokens, text]) + ',"-0":"1.23E+7"}';
    writeFileSync(providers, raw);
    for (const forceRestore of [false, true]) {
      assert.equal((await sync({ forceRestore })).changed, true);
      const result = readFileSync(providers, "utf8");
      const values = result.match(/"values":\s*\[([^\]]*)\]/)[1];
      assert.deepEqual(values.split(",").map((token) => token.trim()), tokens);
      const parsed = JSON.parse(result);
      assert.deepEqual(parsed.strings, [...tokens, text]);
      assert.equal(parsed["-0"], "1.23E+7");
    }
  });
