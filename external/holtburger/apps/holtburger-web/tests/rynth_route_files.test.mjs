import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Atlas } from "../rynth/atlas.js";
import { createHudBridge } from "../rynth/hud_bridge.js";
import { reviewNavFile } from "../rynth/nav_import.js";

const saved = new Map();
let full = false;
const storage = {
  getItem: key => saved.get(key) || null,
  setItem(key, data) {
    if (full) throw new Error("quota");
    saved.set(key, data);
  },
};
const atlas = () => new Atlas({ storage, log() {} });
const win = { __atlas: atlas() };
const bridge = createHudBridge({ win, storage, moduleUrl: rel => new URL("../" + rel, import.meta.url).href });
const bytes = await readFile(new URL("../rynth/testdata/HoltburgTest.nav", import.meta.url));
function file(name, data) {
  return { name, size: data.length, arrayBuffer: async () => Uint8Array.from(data).buffer };
}
const name = "Holtburg.nav";
for (const data of [bytes, Buffer.from("\uFEFF" + bytes, "utf16le")]) {
  const result = await bridge.reviewRoutes(file(name, data));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.choices.length, 1);
  assert.equal(result.choices[0].route.name, "Holtburg");
  assert.equal(result.choices[0].route.legs.length, 13);
}
assert.equal(saved.size, 0);
const matron = await readFile(new URL("../rynth/testdata/MatronHive.nav", import.meta.url));
const { choices: [{ route, warnings }] } = await bridge.reviewRoutes(file("MatronHive.nav", matron));
assert.equal(route.legs.length, 186);
assert.equal(route.portalsUsed, 6);
assert.ok(warnings.length);
assert.equal((await bridge.listRoutes()).length, 0);
assert.equal((await bridge.saveReviewedRoute(route, "  ")).ok, false);
const a = await bridge.saveReviewedRoute(route, " Loop ");
assert.equal(a.name, "Loop");
const b = await bridge.saveReviewedRoute(route, "loop");
assert.equal(b.name, "loop#2");
assert.notEqual(a.id, b.id);
assert.equal(bridge.getSettings().route ?? null, null);
win.__atlas = atlas();
assert.equal((await bridge.savedRoute(a.id)).route.legs.length, 186);
assert.equal((await bridge.savedRoute("missing")).ok, false);
full = true;
assert.equal((await bridge.saveReviewedRoute(route, "Storage full")).ok, false);
assert.deepEqual(win.__atlas.listRoutes(), atlas().listRoutes());
assert.equal(win.__atlas.listRoutes().length, 2);
full = false;

const af = await readFile(new URL("../rynth/testdata/vt/nav/shop_and_follow.af", import.meta.url));
const multi = await bridge.reviewRoutes(file("Shop.af", af));
assert.equal(multi.choices.length, 2);
assert.equal(multi.choices.filter(item => item.route).length, 1);
assert.ok(multi.choices.some(item => item.error));
const shop = multi.choices.find(item => item.name === "shop").route;
assert.equal(shop.portalsUsed, 2);
assert.deepEqual(shop.legs.filter(p => p.portal).map(p => p.meta.navType), ["ptl", "rcl"]);
const vendor = shop.legs[1].meta;
assert.deepEqual([vendor.navType, vendor.name, vendor.vendorId], ["vnd", "Thomas the Merchant", 0x8fff0001]);
assert.equal(shop.legs[2].meta.objName, "Town Crier");
assert.equal(shop.legs[2].meta.navType, "tlk");
assert.equal(shop.legs[3].meta.objName, "Portal to Holtburg");
const legacy = reviewNavFile("NAV: gate once ~~ {\nprt 1 2 3 8FFF0001\n~~ }");
assert.equal(legacy[0].route.legs[0].meta.guid, 0x8fff0001);
const incomplete = reviewNavFile([
  "NAV: broken once ~~ {", "pnt 1 2 3", "pnt 9 8", "~~ }",
  "NAV: separate once ~~ {", "pnt 1 2 3", "~~ }",
  "NAVDATA: short 3 ~~ {", "broken",
].join("\n"));
assert.match(incomplete[0].error, /incomplete/);
assert.equal(incomplete[1].route.legs.length, 1);
assert.ok(incomplete[2].error);

const truncated = "uTank2 NAV 1.2\n1\n2\n0\n3\n4\n5\n0\n";
assert.match(reviewNavFile(truncated)[0].error, /1 of the 2/);
assert.match(reviewNavFile("uTank2 NAV 1.2\n3\nLeader\n123\n")[0].error, /Follow/);
assert.equal((await bridge.reviewRoutes(file("empty.nav", []))).ok, false);
assert.equal((await bridge.reviewRoutes(file("invalid.nav", [1, 2, 3]))).ok, false);
const huge = await bridge.reviewRoutes({ size: 8 * 1024 * 1024 + 1 });
assert.match(huge.error, /8 MiB/);
console.log("RynthSuite route file checks passed");
