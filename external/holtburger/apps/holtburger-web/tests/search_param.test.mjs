import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFlagDiagnostics, readSearchParam } from "../scene3d/search_param.js";

test("flag logging accepts old and new worker readbacks without copying raw URLs or unknown fields", () => {
  const settings = { fetchConcurrency: 8, verifyShards: false, negFaceRetail: true, negFacePerPolyCull: false };
  const old = { ...settings, search: "?autoLogin=1&account=example&password=test", credentials: "private" };
  assert.deepEqual(JSON.parse(formatFlagDiagnostics(JSON.stringify(old))), settings);
  const newer = { ...settings, queryParameterCount: 3 };
  assert.deepEqual(JSON.parse(formatFlagDiagnostics(JSON.stringify(newer))), newer);
  assert.equal(formatFlagDiagnostics('{"fetchConcurrency":"private","queryParameterCount":null}'), "{}");
});

test("switch reads follow query changes and avoid caching mutable inputs", () => {
  assert.equal(readSearchParam("?clouds=on", "clouds"), "on");
  assert.equal(readSearchParam("?clouds=off", "clouds"), "off");
  const params = new URLSearchParams("clouds=on");
  assert.equal(readSearchParam(params, "clouds"), "on");
  params.delete("clouds");
  assert.equal(readSearchParam(params, "clouds"), null);
});
