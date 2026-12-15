// Execute the controller's actual Blob source and detach buffers at both
// ends of the channel, including on a simulated worker error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { resolveObjectURL } from "node:buffer";
import { runInNewContext } from "node:vm";
import { createPackFetchController } from "../scene3d/pack_fetch_controller.js";

function fixture(t, { engine = webcrypto, fail = false } = {}) {
  const calls = [], sent = [];
  const bodies = new Map();
  class LocalWorker {
    constructor(url) {
      const src = resolveObjectURL(url).text();
      this.ctx = {
        crypto: engine,
        postMessage: (data, transfer) => {
          this.onmessage({ data: structuredClone(data, { transfer }) });
        },
      };
      this.ready = src.then(code => runInNewContext(code, { self: this.ctx }));
    }
    async postMessage(data, transfer) {
      const payload = structuredClone(data, { transfer });
      sent.push(data.bytes.byteLength);
      if (fail) return queueMicrotask(() => this.onerror());
      await this.ready;
      await this.ctx.onmessage({ data: payload });
    }
    terminate() {}
  }
  for (const [k, value] of Object.entries({ Worker: LocalWorker, crypto: engine })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value, configurable: true });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, k, saved);
      else delete globalThis[k];
    });
  }
  const ctl = createPackFetchController({
    fetchImpl: async (url, init) => {
      calls.push(init.cache);
      return { ok: true, arrayBuffer: async () => bodies.get(url).slice().buffer };
    },
    setTimeoutImpl: setImmediate, log() {}, warn() {}, error() {},
  });
  function pack(size, byte) {
    const body = new Uint8Array(size).fill(byte);
    const hash = createHash("sha256").update(body).digest("hex").slice(0, 32);
    const url = `http://x/${hash}.hbp`;
    bodies.set(url, body);
    return { body, need: () => ctl.need(url) };
  }
  return { pack, calls, sent, verify: ctl.diag.verify };
}

test("only verified bytes reach every waiter after the worker round trip", async t => {
  const { pack, verify, calls, sent } = fixture(t);
  const a = pack(4, 3), b = pack(256 * 1024, 7), c = pack(512 * 1024, 11);
  const [x, y, z, w] = await Promise.all([a.need(), b.need(), c.need(), b.need()]);
  assert.deepEqual(new Uint8Array(x), a.body);
  assert.deepEqual(new Uint8Array(y), b.body);
  assert.deepEqual(new Uint8Array(z), c.body);
  assert.equal(y, w);
  assert.equal(calls.length, 3);
  assert.deepEqual(sent, [0, 0], "both larger bodies transferred");
  assert.equal(verify.ok, 3);
  assert.equal(verify.workerJobs, 2);
  assert.equal(verify.workerBytes, b.body.length + c.body.length);
  assert.equal(verify.engine, "subtle");
});

test("the insecure-origin worker verifies with the JS engine", async t => {
  const { pack, verify } = fixture(t, { engine: {} });
  const small = pack(127, 23);
  assert.deepEqual(new Uint8Array(await small.need()), small.body);
  assert.equal(verify.workerJobs, 1);
  assert.equal(verify.engine, "wasm");
});

test("corruption in a transferred body still retries once and fails closed", async t => {
  const { pack, verify, calls } = fixture(t);
  const bad = pack(256 * 1024, 17);
  bad.body[42]++;
  await assert.rejects(bad.need(), { kind: "hash-mismatch" });
  assert.deepEqual(calls, [undefined, "reload"]);
  assert.equal(verify.mismatch, 2);
  assert.equal(verify.ok, 0);
});

test("a worker that dies with a transferred body retries from a fresh response", async t => {
  const { pack, verify, calls } = fixture(t, { fail: true });
  const a = pack(256 * 1024, 5);
  assert.deepEqual(new Uint8Array(await a.need()), a.body);
  assert.equal(calls.length, 2);
  assert.equal(verify.ok, 1);
  assert.equal(verify.workerJobs, 0);
});
