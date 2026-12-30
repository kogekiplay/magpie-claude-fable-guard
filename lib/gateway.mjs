import { get } from "node:http";

const defaultAddress = "127.0.0.1:3425";

export function parseLoopbackBaseUrl(rawAddr = defaultAddress) {
  const address = typeof rawAddr === "string" ? rawAddr.trim() : "";
  const match = address.match(/^(?:http:\/\/)?(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1):(\d{1,5})\/?$/i);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new Error("Expected a loopback HTTP gateway with a valid port");
  }
  // Pin localhost and wildcard listeners to a numeric address without DNS.
  const host = match[1].includes(":") ? "[::1]" : "127.0.0.1";
  return new URL("http://" + host + ":" + match[2]);
}

function requestOptions(url) {
  const raw = String(url);
  const parts = raw.match(/^http:\/\/([^/?#\\]+)(\/(?!\/)[^#\\]*)?$/i);
  if (!parts || /[\s\u0000-\u001f]/.test(raw)) throw new Error("Expected a loopback HTTP URL");
  const authority = parts[1];
  // URL serialization omits an explicit default port.
  const base = parseLoopbackBaseUrl(/:\d+$/.test(authority) ? authority : authority + ":80");
  return {
    hostname: base.hostname === "[::1]" ? "::1" : "127.0.0.1",
    port: Number(base.port || 80),
    path: parts[2] || "/",
    agent: false,
  };
}

export async function fetchJson(url, { timeoutMs = 3000, maxBytes = 4 * 1024 * 1024 } = {}) {
  const options = requestOptions(url);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Invalid gateway request limits");
  }

  return new Promise((resolve, reject) => {
    const request = get(options, (response) => {
      response.on("error", () => fail("Gateway response interrupted"));
      response.on("aborted", () => fail("Gateway response interrupted"));
      if (response.statusCode !== 200) return fail("Unexpected gateway HTTP status " + response.statusCode);
      if (Number(response.headers["content-length"]) > maxBytes) return fail("Gateway response too large");

      let size = 0;
      const chunks = [];
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) return fail("Gateway response too large");
        chunks.push(chunk);
      });
      response.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("Invalid gateway JSON"));
        }
      });
    });
    // Bound total wall time, including a peer sending a slow trickle of data.
    const timer = setTimeout(() => fail("Gateway request timed out"), timeoutMs);
    request.on("error", () => fail("Gateway request failed"));

    function fail(message) {
      clearTimeout(timer);
      reject(new Error(message));
      request.destroy();
    }
  });
}

function rows(payload) {
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload)) return payload;
  throw new Error("Expected a gateway list");
}

export async function readGatewaySnapshot({ addr, provider = "claude" } = {}) {
  const base = parseLoopbackBaseUrl(addr);
  // Keep the poll in flight until both bounded requests have stopped.
  const [quotas, models] = await Promise.allSettled([
    fetchJson(new URL("/v1/magpie/quotas?kept=1", base)),
    fetchJson(new URL("/v1/models", base)),
  ]);

  if (quotas.status === "rejected") throw quotas.reason;
  if (models.status === "rejected") throw models.reason;
  const accounts = rows(quotas.value).filter((account) =>
    account?.provider === provider && typeof account.user === "string" && account.user.trim());
  const prefix = provider + "/";
  const ids = new Set();
  for (const model of rows(models.value)) {
    if (typeof model?.id !== "string" || !model.id.startsWith(prefix)) continue;
    const id = model.id.slice(prefix.length).trim();
    if (id) ids.add(id);
  }
  return { accounts, exposedModels: [...ids] };
}
