import assert from "node:assert/strict";
import test from "node:test";
import { collectProxyVisit } from "../dist/index.js";

test("browser monitoring probes independently and deduplicates a completed UTC day", async (t) => {
  const original = new Map();
  const set = (name, value) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  };
  t.after(() => {
    for (const [name, descriptor] of original)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
  });
  set("window", {
    isSecureContext: true,
    location: { origin: "https://example.com" },
  });
  const storage = new Map();
  set("localStorage", {
    getItem: (key) => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
  });
  set(
    "Image",
    class {
      set src(url) {
        assert.equal(this.crossOrigin, "anonymous");
        assert.equal(this.referrerPolicy, "no-referrer");
        queueMicrotask(() => {
          this.naturalWidth = url.includes("proxy") ? 1 : 0;
          if (this.naturalWidth) this.onload();
          else this.onerror();
        });
      }
      removeAttribute() {}
    },
  );
  const messages = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(String(url), "https://example.com/_proxy/report");
    assert.equal(request.credentials, "omit");
    messages.push(JSON.parse(request.body));
    return new Response(null, { status: 204 });
  });
  const options = {
    site: "browser-test",
    ingress: "proxy1",
    probes: {
      origin: "https://origin.example.com/reach",
      proxy1: "https://proxy.example.com/reach",
    },
    reportUrl: "/_proxy/report",
  };
  await assert.rejects(
    collectProxyVisit({
      ...options,
      reportUrl: "https://other.example.com/report",
    }),
    TypeError,
  );
  assert.equal(await collectProxyVisit(options), true);
  assert.equal(await collectProxyVisit(options), false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].ingress, "proxy1");
  assert.equal(messages[0].probes.origin.reachable, false);
  assert.equal(messages[0].probes.proxy1.reachable, true);
  assert.match(messages[0].id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(messages[0]).sort(), [
    "day",
    "id",
    "ingress",
    "probes",
  ]);
});
