// Run after building the web package with wasm-bindgen. An optional first
// argument points at an alternate pkg directory. No browser or server needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(process.argv[2] || join(root, "../pkg"));
const wasm = await import(pathToFileURL(join(pkg, "holtburger_web.js")).href);
wasm.initSync({ module: readFileSync(join(pkg, "holtburger_web_bg.wasm")) });
wasm.init_suite_base_url("/sidecars/");

let requests = 0;
const bytes = 256 * 1024;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  requests++;
  if (url.includes("missing")) return new Response(null, { status: 404 });
  if (url.includes("retry")) return new Response(null, { status: 503 });
  return new Response(new Uint8Array(bytes).fill(35));
};

try {
  for (const [fetchAsset, key] of [
    [wasm.fetch_suite_artifact, 8],
    [wasm.fetch_suite_artifact_by_key, "code4"],
  ]) {
    // Exercise both cache modes as well as the original two-argument API.
    for (const args of [[false], [true], []]) {
      const cached = args[0] !== false;
      wasm.clear_suite_cache();
      requests = 0;
      for (let i = 0; i < 4; i++) {
        const hit = await fetchAsset(key, "tile", ...args);
        assert.equal(hit.length, bytes);
        assert.equal(hit[81], 35);
        assert.equal((await fetchAsset(key, "missing", ...args)).length, 0);
        await assert.rejects(fetchAsset(key, "retry", ...args));
      }
      const store = JSON.parse(wasm.hb_mem_census()).stores.suiteArtifacts;
      if (cached) assert.ok(store.bytes >= bytes && store.bytes < bytes + 1024);
      else assert.equal(store.bytes, 0);
      assert.equal(store.entries, cached ? 2 : 0);
      // A retryable error must always reach the network.
      assert.equal(requests, cached ? 6 : 12);
    }
  }
  console.log("Suite asset transport passed all six Wasm cache cases.");
} finally {
  globalThis.fetch = originalFetch;
}
