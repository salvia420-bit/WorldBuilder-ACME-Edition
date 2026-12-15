// Several render passes and the stall probe read switches every frame.
// Keep only the current string, so history.replaceState and live overrides
// take effect on the next read. Never expose a mutable cached params object.
let lastSearch;
let params;

export function readSearchParam(search, key) {
  // Callers can also supply URLSearchParams or other mutable inputs.
  if (typeof search !== "string") return new URLSearchParams(search).get(key);
  if (search !== lastSearch) {
    params = new URLSearchParams(search);
    lastSearch = search;
  }
  return params.get(key);
}

// Also cover clients with an older wasm package that still reports the
// original query. Only log the numeric and boolean flag readbacks.
export function formatFlagDiagnostics(raw) {
  const flags = JSON.parse(raw);
  const values = {};
  for (const key of ["queryParameterCount", "fetchConcurrency", "verifyShards",
    "negFaceRetail", "negFacePerPolyCull"]) {
    const value = flags[key];
    if (typeof value === "boolean" || Number.isFinite(value)) values[key] = value;
  }
  return JSON.stringify(values);
}
