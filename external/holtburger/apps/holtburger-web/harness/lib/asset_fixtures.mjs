// Keep the gate's preflight and standalone tests on the same real payloads.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// The coverage and registration checks also run the harness on an isolated
// copy of harness/lib with no sibling tools or asset tree.
const catalogTool = new URL("../../../../scripts/split-catalog-regions.mjs", import.meta.url);
const catalogReader = existsSync(catalogTool) ? await import(catalogTool) : null;

export function xu7Fixture() {
  if (process.env.HB_XU7_KTX2) return process.env.HB_XU7_KTX2;
  const original = "/mnt/wbterminal2/xubc7-corpus/statics-lossless/0x06003789.ktx2";
  if (existsSync(original) || !catalogReader) return original;
  // The deployed catalog also contains this exact DAT record. Resolve its
  // content address for this bake instead of pinning a particular shard hash.
  for (const dist of [process.env.HB_CLIP_DIST, process.env.HOLTBURGER_DIST]) {
    if (!dist) continue;
    const catalog = path.join(dist, "manifest", "holtburger-tex-xu7.bin");
    if (!existsSync(catalog)) continue;
    const entry = catalogReader.parseCatalog(readFileSync(catalog)).entries.find(e => e.id === 0x06003789);
    if (!entry) continue;
    const hash = entry.hash.toString("hex");
    const shard = path.join(dist, "shards", hash.slice(0, 2), hash + ".bin");
    if (existsSync(shard)) return shard;
  }
  return original;
}

export function packRegion() {
  if (process.env.HB_PACK_REGION) return process.env.HB_PACK_REGION;
  const original = "/mnt/wbterminal2/reeng/T10/ci-run1";
  if (existsSync(path.join(original, "manifest.json"))) return original;
  const dist = process.env.HOLTBURGER_DIST;
  return dist && existsSync(path.join(dist, "pack-report.json")) ? dist : original;
}
