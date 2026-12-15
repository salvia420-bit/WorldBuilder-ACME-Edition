// Compare the shipped sky to Takram's reference loader using the same four
// files in every mode. No HTTP server, browser, renderer or GPU required.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FileLoader } from "three";
import { PrecomputedTexturesLoader } from "@takram/three-atmosphere";
import { handleTextureWorkerMessage } from "../scene3d/texture_worker.js";
import {
  _resetTexWorkerForTest, _setTexWorkerFactoryForTest, texWorkerStats, TW_JOB_TIMEOUT_MS, workerDecodeExr,
} from "../scene3d/xu7_textures.js";
import { loadAtmosphereLuts } from "../scene3d/atmosphere_exr.js";

const path = new URL("../scene3d/assets/atmosphere/", import.meta.url).href;
const names = ["higher_order_scattering.exr", "irradiance.exr", "scattering.exr", "transmittance.exr"];

function signatures(tables) {
  const result = {};
  for (const [key, texture] of Object.entries(tables)) {
    if (!texture) continue;
    const { data, width, height, depth } = texture.image;
    assert.ok(data instanceof Uint16Array);
    result[key] = [
      width, height, depth, createHash("sha256").update(data).digest("hex"),
      texture.isDataTexture, texture.isData3DTexture, texture.format, texture.type,
      texture.colorSpace, texture.magFilter, texture.minFilter, texture.generateMipmaps,
      texture.flipY, texture.premultiplyAlpha, texture.unpackAlignment,
      texture.wrapS, texture.wrapT, texture.wrapR, texture.version,
    ];
    texture.dispose();
  }
  return result;
}

function worker(mode, jobs) {
  return {
    terminate() {},
    postMessage(msg, transfers = []) {
      const data = structuredClone(msg, { transfer: transfers });
      const reply = (r, transfer = []) => this.onmessage({ data: structuredClone(r, { transfer }) });
      if (msg.type === "job") {
        jobs.push(msg.kind);
        assert.equal(transfers.length, 0);
        if (mode === "reject") {
          reply({ seq: msg.seq, kind: msg.kind, ok: false, type: "result", err: "test" });
          return;
        }
        if (mode === "silent") return;
      }
      handleTextureWorkerMessage(data, reply).catch(err => this.onerror(err));
    },
  };
}

test("the texture worker returns exact half floats and can fall back without reloading", async () => {
  const load = FileLoader.prototype.load;
  const requests = [];
  FileLoader.prototype.load = function (name, success) {
    const url = new URL(name, this.path || path);
    assert.ok(url.href.startsWith(path));
    requests.push(url.pathname.split("/").at(-1));
    const bytes = readFileSync(url);
    queueMicrotask(() => success(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  };
  try {
    const loader = new PrecomputedTexturesLoader({
      format: "exr", combinedScattering: true, higherOrderScattering: true,
    });
    loader.setPath(path);
    const reference = signatures(await loader.loadAsync(""));
    assert.equal(Object.keys(reference).length, 4);
    for (const mode of ["worker", "reject", "off"]) {
      requests.length = 0;
      const jobs = [];
      _resetTexWorkerForTest();
      _setTexWorkerFactoryForTest(() => worker(mode, jobs));
      globalThis.window = { location: { search: "?texWorkers=" + (mode === "off" ? "off" : "2") } };
      const actual = signatures(await loadAtmosphereLuts(path));
      assert.deepEqual(actual, reference, mode);
      assert.deepEqual(requests.sort(), names, mode);
      assert.deepEqual(jobs, mode === "off" ? [] : ["exr", "exr"], mode);
      assert.equal(texWorkerStats().exrDecodes, mode === "worker" ? 2 : 0);
      assert.equal(texWorkerStats().exrFallbacks, mode === "reject" ? 2 : 0);
    }
  } finally {
    FileLoader.prototype.load = load;
    _resetTexWorkerForTest();
    _setTexWorkerFactoryForTest(null);
    delete globalThis.window;
  }
});

test("a stuck worker releases both outstanding sky requests with the original bytes intact", async () => {
  const jobs = [];
  _setTexWorkerFactoryForTest(() => worker("silent", jobs));
  globalThis.window = { location: { search: "?texWorkers=1" } };
  const bytes = Uint8Array.of(1, 2, 3).buffer;
  const timeout = globalThis.setTimeout;
  try {
    // Fire the existing watchdog on demand. Leave readiness and test
    // framework timers alone. No sleep or wall-clock assertion required.
    let expire;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms !== TW_JOB_TIMEOUT_MS) return timeout(fn, ms, ...args);
      expire = fn;
      return 0;
    };
    const both = Promise.all([workerDecodeExr(bytes), workerDecodeExr(bytes)]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof expire, "function");
    expire();
    const results = await both;
    assert.deepEqual(results, [null, null]);
    assert.deepEqual(jobs, ["exr"]);
    assert.equal(texWorkerStats().exrFallbacks, 2);
    assert.deepEqual([...new Uint8Array(bytes)], [1, 2, 3]);
  } finally {
    globalThis.setTimeout = timeout;
    _resetTexWorkerForTest();
    _setTexWorkerFactoryForTest(null);
    delete globalThis.window;
  }
});
