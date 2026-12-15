import { readSquelch, squelchTypesText } from "../app/social_commands.js";
import { vendorLineCost } from "../plugins/commerce_logic.js";
import { spellRecord } from "./content.js";
import { invalid, fault, unsupported } from "./contract.mjs";

// Every nested WASM property below creates a new owned box. Read once,
// convert to plain data and release it before returning to the renderer.
function copy(box, project) {
  if (!box) return null;
  try { return project(box); } finally { box.free(); }
}

function member(box) {
  return copy(box, m => ({ guid: m.guid, name: m.name, online: m.loggedIn,
    rank: m.rank, level: m.level, contributedXp: Number(m.cpTithed) }));
}

export function social({ h, guid }) {
  const profile = copy(h.playerAllegiance(), a => ({
    name: a.name, rank: a.rank, totalDescendants: a.totalVassals, totalMembers: a.totalMembers,
    monarch: member(a.monarch), patron: member(a.patron), self: member(a.myself),
    directVassals: a.vassals.map(member),
  }));
  const friends = copy(h.playerFriends(), list => list.friends.map(row => copy(row, f =>
    ({ guid: f.friendId, name: f.name, online: f.isOnline }))));
  const fellowship = copy(h.playerFellowship(), f => ({
    evenShare: f.evenShare, isLocked: f.isLocked, name: f.name, open: f.open,
    shareXp: f.shareXp, leaderGuid: f.leaderGuid,
    members: f.members.map(row => copy(row, m => ({
      guid: m.guid, name: m.name, level: m.level, shareLoot: m.shareLoot,
      currentHealth: m.currentHealth, currentStamina: m.currentStamina, currentMana: m.currentMana,
      maxHealth: m.maxHealth, maxStamina: m.maxStamina, maxMana: m.maxMana,
    }))),
  }));
  const raw = readSquelch(h);
  const squelch = {
    accounts: Object.fromEntries(raw.characters.filter(i => i.isAccount).map(i => [i.name, i.guid])),
    characters: raw.characters.map(c => ({ guid: c.guid, name: c.name, account: c.isAccount, coverage: squelchTypesText(c.mask) })),
    globals: { name: "Global", coverage: squelchTypesText(raw.globalsMask) },
  };
  return { friends, fellowship, squelch, allegiance: { playerGuid: guid, canSwear: !profile?.patron, refreshing: false, profile } };
}

export function vendor(session, category) {
  const { host, ui } = session;
  const vendorGuid = ui.currentVendor?.();
  if (!vendorGuid) return null;
  const profile = host.TryGetVendorProfile(vendorGuid);
  const stock = host.TryGetVendorState(vendorGuid);
  if (!profile || !stock) return null;
  return {
    vendorGuid, buyMultiplier: stock.buyMultiplier, sellMultiplier: stock.sellMultiplier,
    merchandiseItemTypes: profile.buyAcceptCategories,
    alternateCurrencyWcid: profile.alternateCurrencyWcid, alternateCurrencyName: profile.alternateCurrencyName,
    alternateCurrencyAmount: profile.alternateCurrencyAmount,
    valueLimits: { minimum: profile.hasNoMin ? null : profile.minValue, maximum: profile.hasNoMax ? null : profile.maxValue },
    items: stock.items.map(i => ({
      guid: i.itemGuid, wcid: i.wcid, name: i.name, value: i.value, category: category(0, i.itemType),
      maxStackSize: i.maxStackSize, stackCount: i.stackSize, vendorSupply: i.supply > 0 ? i.supply : null, unitBuyPrice: vendorLineCost(i, stock, 1),
    })),
  };
}


function side(guid, accepted, rows) {
  return { guid, accepted, items: rows.map(row => copy(row, i => i.guid)) };
}

export function trade(session) {
  const { h, guid } = session;
  const view = copy(h.playerTrade(), t => t.isOpen ? {
    partnerGuid: t.partnerGuid, initiatorGuid: session.tradeInitiator ?? 0,
    selfSide: side(guid, t.myAccepted, t.myItems), partnerSide: side(t.partnerGuid, t.partnerAccepted, t.partnerItems),
  } : null);
  // The browser snapshot has no revision. Give each observed offer a new
  // revision and compare again immediately before accepting or adding.
  const signature = JSON.stringify(view);
  if (session.tradeSignature !== signature) {
    session.tradeSignature = signature;
    session.tradeRevision = (session.tradeRevision ?? 0) + 1;
  }
  if (view) view.revision = session.tradeRevision;
  return { trade: view, pendingItems: [] };
}

export function tradeAction(session, a) {
  const { h, host } = session;
  const current = trade(session).trade;
  if (a.kind === "open") {
    if (current || !a.partner || a.partner === session.guid) throw invalid("Invalid trade partner or already trading");
    h.openTrade(a.partner);
    session.tradeInitiator = session.guid;
    return;
  }
  if (!current || current.partnerGuid !== a.partner) throw invalid("Trade partner changed");
  if ((a.kind === "add" || a.kind === "accept") && current.revision !== a.revision) {
    throw fault("busy", "Trade changed. Read the current offer first.");
  }
  switch (a.kind) {
    case "add": {
      const owned = new Set(host.TryGetPlayerInventory().filter(i => !i.equipMask).map(i => i.guid));
      if (!a.items.length || new Set(a.items).size !== a.items.length ||
          a.items.some(g => !owned.has(g) || current.selfSide.items.includes(g))) throw invalid("Invalid trade items");
      for (const item of a.items) h.addToTrade(item, 0);
      return;
    }
    case "accept": return h.acceptTrade();
    case "withdraw": return h.declineTrade();
    case "reset": return h.resetTrade();
    case "close": return h.closeTrade();
    default: throw unsupported(a.kind);
  }
}

export async function hudBars(session) {
  const { getSpellBarSlots, getActiveSpellBar, SPELL_BAR_TABS } = await session.ui.spellBars();
  session.assertWorld();
  const { h, ui } = session;
  const toolbar = ui.hotbar;
  const actionBars = [];
  if (toolbar) {
    const rows = toolbar.getRowCount(), width = toolbar.slotCount() / rows;
    for (let index = 0; index < rows; index++) {
      const cells = [];
      for (let slot = 0; slot < width; slot++) {
        const itemGuid = toolbar.getSlot(index * width + slot)?.itemGuid;
        if (!itemGuid) continue;
        const mode = h.canBeginUseWith(itemGuid) ? "targeted" : h.objectIntProperty(itemGuid, 9) ? "equipment" : "direct";
        cells.push({ slot, content: { kind: "item", itemGuid, mode, name: h.objectName(itemGuid) } });
      }
      actionBars.push({ id: index + 1, index, cells });
    }
  }
  const tabs = Array.from({ length: SPELL_BAR_TABS }, (_, tab) => {
    const slots = [];
    getSpellBarSlots(tab).forEach((spellId, slot) => {
      if (spellId) slots.push({ spellId, slot, name: spellRecord(h, spellId)?.name });
    });
    return { tab, slots };
  });
  return { actionBars, spellBar: { selectedTab: getActiveSpellBar(), tabs } };
}
