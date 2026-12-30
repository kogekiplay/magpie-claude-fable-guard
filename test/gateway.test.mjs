import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchJson, parseLoopbackBaseUrl, readGatewaySnapshot } from "../lib/gateway.mjs";
import { readJsonFile, reconcileOnce, writeJsonAtomic } from "../lib/store.mjs";
import ClaudeFableGuard from "../plugin.mjs";

const pluginDir = dirname(fileURLToPath(new URL("../plugin.mjs", import.meta.url)));
const quotasPath = "/v1/magpie/quotas?kept=1";
const modelsPath = "/v1/models";
const alice = { provider: "claude", user: "ALICE", plan: "pro", windows: [] };
const bob = { provider: "claude", user: "Bob", plan: "team", windows: [{ name: "7 days · Fable" }] };
const opus = { id: "claude/opus" };
const fable = { id: "claude/fable-1" };

async function serve(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = "127.0.0.1:" + server.address().port;
  try {
    await run(addr);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function localGateway(run) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "guard-loopback-"));
  const registry = join(directory, "plugins.json");
  const providers = join(directory, "providers.json");
  const state = join(directory, "claude-fable-guard.state.json");
  const gateway = { accounts: [alice, bob], models: [opus, fable], requests: [] };
  const register = (options) => writeJsonAtomic(registry, { plugins: [{ spec: pluginDir, options }] });
  register({});
  return serve((request, response) => {
    gateway.requests.push(request.url);
    const data = request.url === quotasPath ? gateway.accounts : gateway.models;
    response.end(JSON.stringify({ object: "list", data }));
  }, (addr) => run({ directory, addr, gateway, register, registry, providers, state }))
    .finally(() => rmSync(directory, { recursive: true, force: true }));
}

test("only explicit loopback addresses, localhost, and the local listener wildcard are accepted", () => {
  assert.equal(parseLoopbackBaseUrl().origin, "http://127.0.0.1:3425");
  for (const input of ["127.0.0.1:42", "localhost:42", "0.0.0.0:42", "http://LOCALHOST:42/"]) {
    assert.equal(parseLoopbackBaseUrl(input).origin, "http://127.0.0.1:42");
  }
  for (const input of ["::1:42", "[::1]:42", "http://[::1]:42"]) {
    assert.equal(parseLoopbackBaseUrl(input).origin, "http://[::1]:42");
  }
  for (const input of [
    "", null, "localhost", "localhost:0", "localhost:65536", "localhost:12/path",
    "example.invalid:12", "127.1:12", "127.0.0.2:12", "2130706433:12", "0x7f000001:12",
    "127.0.0.1:12@other:42", "http://x@localhost:12", "localhost:12?x=1", "localhost:12#on",
    "https://localhost:12", "localhost.:12", "[::]:12", "[::ffff:127.0.0.1]:12",
  ]) assert.throws(() => parseLoopbackBaseUrl(input), /loopback/);
});

test("the HTTP reader also validates direct calls before sending requests", async () => {
  for (const url of [
    "https://localhost:3425/", "file:///dev/null", "http://127.0.0.1:12@other:42/",
    "http://user@localhost:12/", "http://localhost:12\\elsewhere", "http://127.0.0.2:12/",
    "http://localhost:12//other/",
  ]) await assert.rejects(fetchJson(url), /loopback/);
  await assert.rejects(fetchJson("http://localhost:12", { maxBytes: 0 }), /limits/);
});

test("quota and model requests overlap and yield only the selected provider's rows and bare IDs",
  async () => {
    const pending = new Map();
    await serve((request, response) => {
      pending.set(request.url, response);
      if (pending.size !== 2) return;
      pending.get(quotasPath).end(JSON.stringify({ data: [
        alice, bob, { ...bob, provider: "other" }, { ...alice, user: " " }, null,
      ] }));
      pending.get(modelsPath).end(JSON.stringify({ data: [
        fable, { id: "other/opus" }, opus, fable, { id: "claude/" }, null, { id: "alias" },
      ] }));
    }, async (addr) => {
      const result = await readGatewaySnapshot({ addr, provider: "claude" });
      assert.deepEqual(result, { accounts: [alice, bob], exposedModels: ["fable-1", "opus"] });
    });
  });

test("HTTP failure, malformed JSON, redirect, size and time limits fail closed", async () => {
  const requests = [];
  await serve((request, response) => {
    requests.push(request.url);
    switch (request.url) {
      case "/redirect":
        response.writeHead(302, { location: "/elsewhere" });
        return response.end("sensitive-body");
      case "/bad":
        response.writeHead(401);
        return response.end("sensitive-body");
      case "/json":
        return response.end("{sensitive-body");
      case "/size":
        response.writeHead(200, { "content-length": "100" });
        return response.end("x".repeat(100));
      case "/stream":
        response.write("1234");
        return response.end("5678");
      case "/slow":
        return;
      default:
        return response.end("{}");
    }
  }, async (addr) => {
    const read = (path, limits) => fetchJson("http://" + addr + path, limits);
    await assert.rejects(read("/redirect"), /302/);
    assert.equal(requests.includes("/elsewhere"), false);
    await assert.rejects(read("/bad"), (error) => /401/.test(error.message) && !/sensitive/.test(error.message));
    await assert.rejects(read("/json"), (error) => /JSON/.test(error.message) && !/sensitive/.test(error.message));
    await assert.rejects(read("/size", { maxBytes: 4 }), /too large/);
    await assert.rejects(read("/stream", { maxBytes: 4 }), /too large/);
    await assert.rejects(read("/slow", { timeoutMs: 50 }), /timed out/);
    assert.deepEqual(await read("/ok", { maxBytes: 2 }), {});
    await assert.rejects(readGatewaySnapshot({ addr }), /list/);
  });
});

test("loopback sync handles new models, upgrades, changed options and offline disable", () =>
  localGateway(async ({ directory, addr, gateway, register, registry, providers, state }) => {
    const sync = () => reconcileOnce({ directory, pluginDir, addr });
    const lists = () => readJsonFile(providers).providers[0].accountModels;
    assert.equal((await sync()).summary.adopted, 1);
    assert.deepEqual(lists(), { alice: ["opus"] });
    gateway.models.push({ id: "claude/haiku" }, { id: "claude/fable-2" });
    assert.equal((await sync()).summary.updated, 1);
    assert.deepEqual(lists(), { alice: ["opus", "haiku"] });
    gateway.accounts = [{ ...alice, plan: "max" }, bob];
    assert.equal((await sync()).summary.restored, 1);
    assert.equal(lists(), undefined);
    register({ excludeAccounts: ["BOB"] });
    assert.equal((await sync()).summary.adopted, 1);
    assert.deepEqual(lists(), { bob: ["opus", "haiku"] });
    writeJsonAtomic(registry, { plugins: [] });
    assert.equal((await sync()).summary.restored, 1);
    assert.equal(existsSync(state), false);
    assert.equal(gateway.requests.length, 8);
  }));

test("host starts immediately, avoids overlapping polls, reschedules and restores on exit", () =>
  localGateway(async ({ directory, addr, gateway, register, registry, providers, state }) => {
    const oldAddress = process.env.MAGPIE_ADDR;
    const oldInterval = globalThis.setInterval;
    const oldClear = globalThis.clearInterval;
    const oldListeners = process.listeners("exit");
    const timers = [];
    let onExit;
    try {
      process.env.MAGPIE_ADDR = addr;
      globalThis.setInterval = (run, milliseconds) => {
        const handle = { run, milliseconds, unref() { this.unreferenced = true; } };
        timers.push(handle);
        return handle;
      };
      globalThis.clearInterval = (handle) => { handle.cleared = true; };
      register({ pollIntervalMs: 5000 });
      assert.deepEqual(ClaudeFableGuard({ directory }), {});
      onExit = process.listeners("exit").find((listener) => !oldListeners.includes(listener));
      await timers[0].run();
      for (let i = 0; i < 100 && !existsSync(state); i++) await delay(10);
      assert.equal(existsSync(state), true);
      assert.equal(gateway.requests.length, 2);
      assert.equal(timers[0].cleared, true);
      assert.equal(timers[1].unreferenced, true);
      assert.equal(timers[1].milliseconds, 5000);
      register({ pollIntervalMs: 1 });
      await timers[1].run();
      assert.equal(timers[2].milliseconds, 2000);
      writeJsonAtomic(registry, { plugins: [] });
      onExit();
      assert.equal(timers[2].cleared, true);
      assert.equal(existsSync(state), false);
      assert.deepEqual(readJsonFile(providers).providers, [{ id: "claude" }]);
    } finally {
      if (onExit) process.removeListener("exit", onExit);
      globalThis.setInterval = oldInterval;
      globalThis.clearInterval = oldClear;
      if (oldAddress === undefined) delete process.env.MAGPIE_ADDR;
      else process.env.MAGPIE_ADDR = oldAddress;
    }
  }));

test("CLI status, preview, sync and offline restore share the normal plugin entry point", () =>
  localGateway(async ({ directory, addr, providers, registry, state }) => {
    const argv = process.argv;
    const exitCode = process.exitCode;
    const log = console.log;
    const error = console.error;
    const output = [];
    const errors = [];
    writeJsonAtomic(registry, { plugins: [{ spec: directory }] });
    symlinkSync(join(pluginDir, "lib"), join(directory, "lib"));
    async function run(command, ...flags) {
      // A distinct entry path per invocation avoids the runtime's module cache.
      const main = join(directory, "entry-" + (output.length + errors.length) + ".mjs");
      copyFileSync(join(pluginDir, "plugin.mjs"), main);
      process.argv = [argv[0], main, command, "--dir", directory, ...flags];
      process.exitCode = 0;
      await import(pathToFileURL(main).href);
      return process.exitCode;
    }
    try {
      console.log = (line) => output.push(line);
      console.error = (line) => errors.push(line);
      assert.equal(await run("status", "--addr", addr), 0);
      assert.equal(JSON.parse(output[0]).dryRun, true);
      assert.equal(await run("sync", "--dry-run", "--addr", addr), 0);
      assert.equal(existsSync(providers), false);
      assert.equal(existsSync(state), false);
      assert.equal(await run("sync", "--addr", addr), 0);
      assert.equal(existsSync(state), true);
      assert.equal(await run("restore"), 0);
      assert.equal(existsSync(state), false);
      assert.equal(await run("restore", "--dry-run"), 2);
      assert.equal(await run("sync", "--addr", "invalid"), 1);
      assert.equal(errors.length, 2);
      assert.equal(output.join("").toLowerCase().includes("alice"), false);
    } finally {
      console.log = log;
      console.error = error;
      process.argv = argv;
      process.exitCode = exitCode ?? 0;
    }
  }));
