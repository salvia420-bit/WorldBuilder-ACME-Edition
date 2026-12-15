// scene3d/vehicle/economy_hud.js — Town Control, Prospecting, Industry & Logistics DOM HUD (`#hb-economy-hud`)
// Zero Canvas2D, zero innerHTML, dirty-checked DOM updates, guaranteed 0 DOM writes after dispose().
// Uses `id="hb-economy-hud"` so `[id^=hb-]` hides it cleanly in screenshots when requested.

import { townName } from "./town_registry.js";
import { ECONOMY_KIND_TO_WCID, ECONOMY_UNIT_SPECS, SPECIALIZED_CONTAINER_SPECS } from "./economy_specs.js";

export const ECONOMY_HUD_ID = "hb-economy-hud";
export const ECONOMY_HUD_STYLE_ID = "hb-economy-hud-style";

const CONTROL_STATE_NAMES = Object.freeze({
  0: "UNCLAIMED",
  1: "HELD",
  2: "BREACHING",
  3: "CONTESTED",
  4: "RECEIVERSHIP",
});

const SIEGE_KIND_NAMES = Object.freeze({
  1: "BREACH STARTED",
  2: "CONTESTED HOLD",
  3: "SUPPLY DEPOSITED",
  4: "STARVATION WARNING",
  5: "SIEGE COLLAPSED",
  6: "TOWN CAPTURED",
  7: "RECEIVERSHIP",
});

const CSS = `
#${ECONOMY_HUD_ID}{position:fixed;right:12px;z-index:58;
  --econ-top:clamp(12px,calc(100 * var(--hb-hud-vh,1vh) - 408px),156px);top:var(--econ-top);
  width:min(max(284px,calc(225px / var(--hb-ui-scale,1))),calc(100 * var(--hb-hud-vw,1vw) - 24px));
  font:500 max(13px,calc(12px / var(--hb-ui-scale,1)))/1.45 system-ui,sans-serif;color:#f2eee5;font-variant-numeric:tabular-nums;
  text-shadow:0 1px 2px #000;pointer-events:none}
#${ECONOMY_HUD_ID} .hb-econ-panel{background:linear-gradient(140deg,#202a2af5,#11181bf2);
  border:1px solid #aa884b;border-radius:6px;box-shadow:inset 0 0 0 3px #090e1190,0 5px 18px #0007;
  max-height:calc(100 * var(--hb-hud-vh,1vh) - var(--econ-top) - 12px);box-sizing:border-box;overflow:hidden;
  display:flex;flex-direction:column;pointer-events:auto}
#${ECONOMY_HUD_ID} .hb-econ-body{padding:0 13px 12px;min-height:0;overflow:auto;overscroll-behavior:contain}
#${ECONOMY_HUD_ID} .hb-econ-hdr{padding:9px 13px 0;display:flex;flex:none;gap:8px;align-items:center;justify-content:space-between}
#${ECONOMY_HUD_ID} .hb-econ-title{font:600 1.54em/1.15 Georgia,serif;color:#f8d893;overflow-wrap:anywhere}
#${ECONOMY_HUD_ID} .hb-econ-close{flex:none;width:2em;height:2em;margin:-4px -6px -4px 0;
  padding:0;color:#f4e5c5;font:1.59em/1 system-ui;background:none;border:1px solid transparent;cursor:pointer}
#${ECONOMY_HUD_ID} .hb-econ-close:hover,#${ECONOMY_HUD_ID} .hb-econ-close:focus-visible{background:#ffffff17;border-color:#aa884b}
#${ECONOMY_HUD_ID} .hb-econ-badge{flex:none;padding:0 13px;font-weight:700;font-size:.86em;letter-spacing:.08em;color:#89ded9}
#${ECONOMY_HUD_ID} .hb-econ-badge.warn{color:#ffcc71}
#${ECONOMY_HUD_ID} .hb-econ-badge.crit{color:#ff9387}
#${ECONOMY_HUD_ID} .hb-econ-badge.ok{color:#a5efac}
#${ECONOMY_HUD_ID} .hb-econ-sec{border-top:1px solid #aa884b77;margin-top:7px;padding-top:6px}
#${ECONOMY_HUD_ID} .hb-econ-sec:not(:has(.hb-econ-row:not(:empty))){display:none}
#${ECONOMY_HUD_ID} .hb-econ-lbl{font-size:.86em;font-weight:700;color:#f8d893;letter-spacing:.055em}
#${ECONOMY_HUD_ID} .hb-econ-row{overflow-wrap:anywhere}
#${ECONOMY_HUD_ID} .hb-econ-trade{display:flex;justify-content:space-between;gap:10px;
  color:#ffe6ae;font-weight:600}
`;

function mkEl(doc, tag, cls = "", id = "") {
  const n = doc.createElement(tag);
  if (!n.style) n.style = {};
  if (cls) n.className = cls;
  if (id) n.id = id;
  return n;
}

function append(parent, child) {
  if (parent && child && typeof parent.appendChild === "function") parent.appendChild(child);
  return child;
}

function toFiniteNumber(v, fallback = 0) {
  if (v === null || v === undefined || typeof v === "boolean" || typeof v === "object") return fallback;
  if (typeof v === "string" && v.trim() === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function fmtNum(v) {
  return Math.round(toFiniteNumber(v, 0)).toLocaleString("en-US");
}

function fmtFixed(v, digits = 2, fallback = 0) {
  return toFiniteNumber(v, fallback).toFixed(digits);
}

function fmtId(v) {
  if (typeof v === "bigint") return v >= 0n ? v.toString() : "0";
  if (typeof v === "number") return Number.isFinite(v) ? String(Math.trunc(v)) : "0";
  if (typeof v === "string") {
    const s = v.trim();
    return /^\d+$/.test(s) ? s : "0";
  }
  return "0";
}

function fmtClock(sec) {
  const n = toFiniteNumber(sec, 0);
  const s = n > 0 ? Math.floor(n) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${m}:${String(r).padStart(2, "0")}`;
}

function routeTown(id) {
  const key = fmtId(id);
  return townName(key) || (key === "0" ? "Unknown town" : `Town #${key}`);
}

function itemLabel(wcid) {
  const key = fmtId(wcid);
  return ECONOMY_UNIT_SPECS[key]?.name || SPECIALIZED_CONTAINER_SPECS[key]?.name || `Item #${key}`;
}

function facilitySpec(fac) {
  return ECONOMY_UNIT_SPECS[ECONOMY_KIND_TO_WCID[fmtId(fac?.kind)]];
}

function sectionCounts(left, a, right, b) {
  return [a && `${left} (${a})`, b && `${right} (${b})`].filter(Boolean).join(" · ");
}

// IndustryFacilityState sends a magnitude for both producers and consumers.
// Use the spec only for direction. ACE reports zero when a unit is inactive.
function facilityTotals(facilities) {
  let watts = 0, stored = 0, capacity = 0;
  let known = true;
  for (const f of facilities) {
    const spec = facilitySpec(f);
    const power = toFiniteNumber(f?.powerWatts, null);
    if (power === null || (power && !spec?.powerKw)) known = false;
    else if (power) watts += Math.abs(power) * Math.sign(spec.powerKw);
    const charge = toFiniteNumber(f?.bufferJoules, null);
    if (spec?.capacityJoules && charge !== null) {
      stored += Math.max(0, Math.min(charge, spec.capacityJoules));
      capacity += spec.capacityJoules;
    }
  }
  const net = known ? `Net ${watts > 0 ? "+" : ""}${fmtFixed(watts / 1000, 1)} kW` : "Net unknown";
  return capacity ? `${net} · Battery ${Math.round(stored * 100 / capacity)}%` : net;
}

export function createEconomyHud(deps = {}) {
  const doc = deps.document ?? (typeof document !== "undefined" ? document : null);

  let rootEl = null;
  let bodyEl = null;
  let styleEl = null;
  let titleEl, closeEl, buyEl, sellEl;
  let badgeEl = null;
  let townLineEl = null;
  let siegeLineEl = null;
  let treasuryLineEl = null;
  let eventLineEl = null;
  let surveyLineEl = null;
  let indLbl = null;
  let logLbl = null;
  let facilityLineEl = null;
  let powerLineEl = null;
  let convoyLineEl = null;
  let orderLineEl = null;

  let disposed = false;
  let showing = false;
  const cache = Object.create(null);

  function setTxt(node, key, val) {
    if (!node || cache[key] === val) return;
    cache[key] = val;
    node.textContent = val;
  }

  function setCls(node, key, val) {
    if (!node || cache[key] === val) return;
    cache[key] = val;
    node.className = val;
  }

  function setDisplay(val) {
    if (!rootEl || !rootEl.style || cache._disp === val) return;
    cache._disp = val;
    rootEl.style.display = val;
  }

  function ensure() {
    if (disposed || !doc || rootEl) return;
    if (typeof doc.getElementById === "function" && !doc.getElementById(ECONOMY_HUD_STYLE_ID) && doc.head) {
      styleEl = mkEl(doc, "style", "", ECONOMY_HUD_STYLE_ID);
      styleEl.textContent = CSS;
      append(doc.head, styleEl);
    }
    rootEl = mkEl(doc, "div", "", ECONOMY_HUD_ID);
    rootEl.style.display = showing ? "block" : "none";
    append(doc.body, rootEl);

    const panel = append(rootEl, mkEl(doc, "div", "hb-econ-panel"));
    const hdr = append(panel, mkEl(doc, "div", "hb-econ-hdr"));
    titleEl = append(hdr, mkEl(doc, "span", "hb-econ-title"));
    closeEl = append(hdr, mkEl(doc, "button", "hb-econ-close"));
    closeEl.type = "button";
    closeEl.title = "Close (Esc)";
    closeEl.textContent = "×";
    closeEl.setAttribute?.("aria-label", "Close economy panel");
    closeEl.addEventListener?.("click", hide);
    badgeEl = append(panel, mkEl(doc, "div", "hb-econ-badge"));
    badgeEl.setAttribute?.("role", "status");
    bodyEl = append(panel, mkEl(doc, "div", "hb-econ-body"));
    const townSec = append(bodyEl, mkEl(doc, "div", "hb-econ-sec"));
    const trade = append(townSec, mkEl(doc, "div", "hb-econ-trade"));
    buyEl = append(trade, mkEl(doc, "span"));
    sellEl = append(trade, mkEl(doc, "span"));
    townLineEl = append(townSec, mkEl(doc, "div", "hb-econ-row"));
    siegeLineEl = append(townSec, mkEl(doc, "div", "hb-econ-row"));
    treasuryLineEl = append(townSec, mkEl(doc, "div", "hb-econ-row"));
    eventLineEl = append(townSec, mkEl(doc, "div", "hb-econ-row"));

    const indSec = append(bodyEl, mkEl(doc, "div", "hb-econ-sec"));
    indLbl = append(indSec, mkEl(doc, "div", "hb-econ-lbl"));
    surveyLineEl = append(indSec, mkEl(doc, "div", "hb-econ-row"));
    facilityLineEl = append(indSec, mkEl(doc, "div", "hb-econ-row"));
    powerLineEl = append(indSec, mkEl(doc, "div", "hb-econ-row"));

    const logSec = append(bodyEl, mkEl(doc, "div", "hb-econ-sec"));
    logLbl = append(logSec, mkEl(doc, "div", "hb-econ-lbl"));
    convoyLineEl = append(logSec, mkEl(doc, "div", "hb-econ-row"));
    orderLineEl = append(logSec, mkEl(doc, "div", "hb-econ-row"));
  }

  function update(snapshot = null) {
    if (disposed || !doc) return;
    const s = snapshot && typeof snapshot === "object" ? snapshot : {};
    const towns = Array.isArray(s.towns) ? s.towns : [];
    const siegeEvents = Array.isArray(s.siegeEvents) ? s.siegeEvents : [];
    const focus = s.focusTownId;
    const inTown = r => toFiniteNumber(r?.townId) === focus;
    const relevant = (rows, match) => Array.isArray(rows) ? (focus ? rows.filter(match) : rows) : [];
    const facilities = relevant(s.facilities, inTown);
    const convoys = relevant(s.convoys, r =>
      toFiniteNumber(r?.originTownId) === focus || toFiniteNumber(r?.destTownId) === focus);
    const orders = relevant(s.orders, inTown);

    ensure();
    if (!rootEl) return;
    setDisplay(showing ? "block" : "none");

    const town = focus ? towns.find(t => t?.townId === focus) : towns[towns.length - 1];
    const id = focus || town?.townId;
    if (cache.focus !== focus) {
      bodyEl.scrollTop = 0;
      cache.focus = focus;
    }
    const name = townName(id) || (town ? `Town #${fmtId(id)}` : "Economy");
    const waiting = s.townRequest === "pending";
    const timeout = s.townRequest === "timeout";
    setTxt(titleEl, "title", name);
    if (town && typeof town === "object") {
      const stCode = Math.trunc(toFiniteNumber(town.controlState, 0));
      const stName = CONTROL_STATE_NAMES[stCode] || `STATE ${stCode}`;
      const siege = stCode === 2 || stCode === 3;
      const tone = stCode === 1 ? " ok" : siege ? " crit" : stCode === 4 ? " warn" : "";
      setCls(badgeEl, "badgeCls", "hb-econ-badge" + tone);
      setTxt(badgeEl, "badgeTxt", stName + (waiting ? " · REFRESHING" : timeout ? " · LAST KNOWN" : ""));
      const owner = fmtId(town.ownerMonarchId), attacker = fmtId(town.attackerMonarchId);
      setTxt(townLineEl, "town", [owner !== "0" && `Owner #${owner}`, attacker !== "0" && `Challenger #${attacker}`].filter(Boolean).join(" · "));
      setTxt(siegeLineEl, "siege", siege ? `Hold ${fmtClock(town.holdElapsedSec)} / 8h · Supply ${fmtClock(town.supplyMeterSec)} / 90m` : "");
      setTxt(buyEl, "buy", `Buy x${fmtFixed(town.tariffBuyMul, 2, 1)}`);
      setTxt(sellEl, "sell", `Sell x${fmtFixed(town.tariffSellMul, 2, 1)}`);
      setTxt(treasuryLineEl, "treas", `Treasury ${fmtNum(town.treasuryPyreals)}p · Escrow ${fmtNum(town.escrowPyreals)}p`);
    } else {
      setCls(badgeEl, "badgeCls", "hb-econ-badge");
      setTxt(badgeEl, "badgeTxt", waiting ? "REQUESTING TOWN STATUS…" : timeout ? "NO REPLY · TRY AGAIN" : "");
      setTxt(townLineEl, "town", "");
      setTxt(siegeLineEl, "siege", "");
      setTxt(treasuryLineEl, "treas", "");
      setTxt(buyEl, "buy", "");
      setTxt(sellEl, "sell", "");
    }

    const ev = siegeEvents.findLast(e => e && (!id || e.townId === id));
    const evKind = Math.trunc(toFiniteNumber(ev?.kind, 0));
    const spoils = toFiniteNumber(ev?.treasurySpoils, 0);
    const place = !id && ev ? townName(ev.townId) || `Town #${fmtId(ev.townId)}` : "";
    setTxt(eventLineEl, "ev", ev
      ? [place, SIEGE_KIND_NAMES[evKind] || `Event #${evKind}`, spoils > 0 && `${fmtNum(spoils)}p`].filter(Boolean).join(" · ")
      : "");

    // Survey messages have no town ID. Only associate a deposit with an
    // inspected town through a reporting facility. ID 0 means unassigned.
    const deposits = focus && new Set(facilities.map(f => fmtId(f.depositId)));
    const surveys = relevant(s.surveys, row => {
      const key = fmtId(row?.depositId);
      return key !== "0" && deposits.has(key);
    });
    setTxt(indLbl, "indHdr", sectionCounts("SURVEYS", surveys.length, "FACILITIES", facilities.length));
    setTxt(logLbl, "logHdr", sectionCounts("CONVOYS", convoys.length, "ORDERS", orders.length));
    const sv = surveys.at(-1);
    if (sv && typeof sv === "object") {
      const attn = (Math.trunc(toFiniteNumber(sv.flags, 0)) & 0x01) ? " [EM-ATTN]" : "";
      const gradePct = toFiniteNumber(sv.gradeBps, 0) / 100;
      const gravity = toFiniteNumber(sv.apiGravity, 0);
      const oil = gravity ? ` · ${fmtFixed(gravity, 1)}°API` : "";
      setTxt(
        surveyLineEl,
        "sv",
        `Deposit #${fmtId(sv.depositId)} · ${fmtFixed(sv.depthM, 0)} m · ${fmtFixed(gradePct, 1)}%${oil}${attn}`
      );
    } else {
      setTxt(surveyLineEl, "sv", "");
    }

    const fac = facilities[facilities.length - 1] || null;
    const unit = facilitySpec(fac);
    const progress = toFiniteNumber(fac?.progressPct, null);
    const pct = progress === null || unit?.capacityJoules ? "" : ` · ${Math.round(progress)}%`;
    setTxt(
      facilityLineEl,
      "fac",
      fac && typeof fac === "object"
        ? `${unit?.name || "Facility"} #${fmtId(fac.facilityGuid)}${pct}`
        : ""
    );
    setTxt(powerLineEl, "power", fac ? facilityTotals(facilities) : "");

    const cv = convoys[convoys.length - 1] || null;
    let cvText = "";
    if (cv && typeof cv === "object") {
      const vc = Math.trunc(toFiniteNumber(cv.vehicleClass, 0));
      const cvClass = vc === 4 ? "SHIP" : (vc === 3 ? "TRUCK" : "CONVOY");
      const mode = cv.lodState === 1 ? "MICRO " : cv.lodState === 0 ? "MACRO " : "";
      const fuel = toFiniteNumber(cv.fuelLiters, null);
      const cvFuel = fuel === null ? "" : ` · ${fmtFixed(fuel, 0)} L`;
      cvText = `${mode}${cvClass} #${fmtId(cv.convoyId)} · ${routeTown(cv.originTownId)} → ${routeTown(cv.destTownId)}${cvFuel}`;
    }
    setTxt(convoyLineEl, "cv", cvText);

    const ord = orders[orders.length - 1] || null;
    setTxt(
      orderLineEl,
      "ord",
      ord && typeof ord === "object"
        ? `Order #${fmtId(ord.orderId)} · ${fmtId(ord.quantity)} × ${itemLabel(ord.itemWcid)} · ${fmtNum(ord.rewardPyreals)}p`
        : ""
    );
  }

  function show(snapshot = null) {
    if (disposed) return;
    if (!showing && bodyEl) bodyEl.scrollTop = 0;
    showing = true;
    ensure();
    setDisplay("block");
    snapshot ??= deps.snapshot?.();
    if (snapshot) update(snapshot);
  }

  function hide() {
    if (showing) deps.onHide?.();
    showing = false;
    setDisplay("none");
  }

  function toggle(snapshot = null) {
    if (showing) hide();
    else show(snapshot);
    return showing;
  }

  function isVisible() {
    return showing && !disposed;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    showing = false;
    try { rootEl?.parentNode?.removeChild?.(rootEl); } catch (_) {}
    try { styleEl?.parentNode?.removeChild?.(styleEl); } catch (_) {}
    closeEl?.removeEventListener?.("click", hide);
    closeEl = titleEl = buyEl = sellEl = null;
    rootEl = null;
    bodyEl = null;
    styleEl = null;
    badgeEl = null;
    townLineEl = null;
    siegeLineEl = null;
    treasuryLineEl = null;
    eventLineEl = null;
    surveyLineEl = null;
    indLbl = null;
    logLbl = null;
    facilityLineEl = null;
    powerLineEl = null;
    convoyLineEl = null;
    orderLineEl = null;
  }

  return { show, hide, toggle, isVisible, update, dispose };
}
