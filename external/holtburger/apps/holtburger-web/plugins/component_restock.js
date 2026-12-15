// Shared by the shopping list and the web Live API. Editing targets and
// filling a list do not perform purchases.
import { vendorLineCost, vendorRemaining } from "./commerce_logic.js";

function key({ h, guid, worldName }) {
  return "hb.live.targets." + JSON.stringify([worldName, h.accountName, guid]);
}
export function loadTargets(session) {
  return JSON.parse(localStorage.getItem(key(session)) ?? "[]");
}
export function saveTargets(session, targets) {
  if (targets.length) localStorage.setItem(key(session), JSON.stringify(targets));
  else localStorage.removeItem(key(session));
}

export function fillDraft({ vendor, items, buys, sells, targets, inventory, components, category, budget }) {
  const lines = new Map(buys.map(({ item, amount }) => [item, amount]));
  const catalog = new Map(components.map(c => [c.wcid, c]));
  const stock = new Map(items.map(i => [i.itemGuid, i]));
  const counts = new Map(), shortfalls = [];
  let budgetReached = false;
  const add = (id, n) => counts.set(id, (counts.get(id) ?? 0) + n);
  for (const i of inventory) if (!sells.includes(i.guid)) add(i.wcid, i.stackSize || 1);
  let left = budget ?? Infinity;
  for (const [id, n] of lines) {
    const i = stock.get(id);
    if (!i) throw new Error("Vendor stock changed");
    add(i.wcid, n);
    left -= vendorLineCost(i, vendor, n);
  }
  for (const [wcid, target] of targets) {
    const c = catalog.get(wcid);
    if (!c || category && c.category !== category) continue;
    let need = target - (counts.get(wcid) ?? 0);
    if (need <= 0) continue;
    for (const item of items) {
      if (item.wcid !== wcid || !need) continue;
      const queued = lines.get(item.itemGuid) ?? 0;
      const base = queued ? vendorLineCost(item, vendor, queued) : 0;
      const cost = n => n ? vendorLineCost(item, vendor, queued + n) - base : 0;
      let lo = 0, hi = Math.min(need, vendorRemaining(item, queued), 5000 - queued);
      if (hi <= 0) continue;
      if (cost(hi) > left) budgetReached = true;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (cost(mid) <= left) lo = mid;
        else hi = mid - 1;
      }
      if (lo) {
        lines.set(item.itemGuid, queued + lo);
        need -= lo;
        left -= cost(lo);
      }
    }
    if (need) shortfalls.push({ name: c.name, quantity: need });
  }
  return { budgetReached, shortfalls, draft: { vendor: vendor.vendorGuid, sells,
    buys: Array.from(lines, ([item, amount]) => ({ item, amount })) } };
}

export async function editRestock(h, vendor, inventory, buys, balance, apply) {
  if (!h?.playerGuid()) throw new Error("Enter the world before editing targets");
  const server = h.serverInfo?.();
  const session = { h, guid: h.playerGuid(), worldName: server?.name };
  server?.free();
  const response = await fetch(new URL("../data/spell-components.json", import.meta.url));
  if (!response.ok) throw new Error("Could not load the component catalog");
  const data = await response.json();
  const unique = new Map(Object.values(data.components).filter(c => c.wcid).map(c => [c.wcid, c]));
  const targets = new Map(loadTargets(session));
  const components = [...unique.values()].sort((a,b) => a.name.localeCompare(b.name));
  const dialog = document.createElement("dialog");
  dialog.style.cssText = "width:min(32rem,90vw);max-height:80vh;padding:1rem;background:#20180e;color:#f3e6c3;" +
    "border:1px solid #ac8b51;border-radius:5px;font:14px system-ui;box-shadow:0 6px 40px #000a";
  function el(tag, parent, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }
  el("strong", dialog, "Spell component targets");
  el("p", dialog, "Set how many to carry. Fill adds missing components to your buying list for review.");
  const filter = el("input", dialog);
  filter.type = "search";
  filter.placeholder = "Search components";
  filter.setAttribute("aria-label", filter.placeholder);
  const list = el("div", dialog);
  list.style.cssText = "overflow:auto;max-height:43vh;margin:.8rem 0";
  const inputs = [];
  for (const c of components) {
    const row = el("label", list);
    row.style.cssText = "display:grid;grid-template-columns:1fr 6rem 5rem;align-items:center;gap:.5rem;padding:.25rem";
    el("span", row, c.name);
    const count = inventory.filter(i => i.wcid === c.wcid).reduce((n,i) => n + (i.stackSize || 1), 0);
    el("span", row, count + " held");
    const input = el("input", row);
    Object.assign(input, { type: "number", min: "0", max: "5000", value: String(targets.get(c.wcid) ?? 0) });
    inputs.push({ row, input, c });
  }
  filter.oninput = () => {
    for (const {row, c} of inputs) row.style.display = c.name.toLowerCase().includes(filter.value.toLowerCase()) ? "grid" : "none";
  };
  const message = el("p", dialog);
  function button(label, handler) {
    const b = el("button", dialog, label);
    b.className = "hbk-btn";
    b.style.marginRight = ".4rem";
    b.onclick = handler;
  }
  function save(fill) {
    if (h.playerGuid() !== session.guid) return dialog.close();
    for (const {input,c} of inputs) {
      if (!input.reportValidity()) return;
      const n = Number(input.value);
      if (n) targets.set(c.wcid, n);
      else targets.delete(c.wcid);
    }
    try {
      const entries = [...targets].sort(([a],[b]) => a-b);
      saveTargets(session, entries);
      if (fill) apply(fillDraft({ vendor, items:vendor.items, buys, sells:[], targets: entries,
        inventory, components, budget: balance }));
      dialog.close();
    } catch (error) { message.textContent = error.message; }
  }
  button("Save and fill", () => save(true));
  button("Save", () => save(false));
  button("Cancel", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.addEventListener("keydown", e => e.stopPropagation());
  document.body.append(dialog);
  dialog.showModal();
}
