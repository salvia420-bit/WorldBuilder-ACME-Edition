// One outstanding transaction. Verify the effect, including after a relog.
// A sent packet or a use-done event alone cannot confirm a reward.
import { hearContract, acceptContract, guardConfirmed } from "./contracts.js";
import { bonusReceipt, brokerResult, brokerStatus, hearBonus } from "./broker.js";
import { count, shopOrder } from "./economy.js";
import { distance } from "./planner.js";
import { isEnvCellId } from "../nav_frame.js";
import { progress, record } from "./memory.js";
import { supplyKey, trinket } from "./fieldwork.js";
import { nearEntrance } from "./dungeons.js";
import { sameLanding } from "./recall_magic.js";
import { trophyResult } from "./trophies.js";
import { exitArrival } from "./surface.js";
import { focusArrival, paidStall } from "./resupply.js";
import { rationConfirmed, rationPrompt, sendRation } from "./rations.js";
import { rememberSupply } from "./stamina.js";
import { charged, sendCharge } from "./mana_charge.js";
import { fitsSlot } from "./outfit.js";
import { NOTE_BUY_AFTER_SELL_MS, noteTotalFace } from "./trade_notes.js";

// ACE can accept part of a basket. Require an exact payment for the
// removed subset and identifiable, unchanged copies for any refusals.
function receipt(order,items) {
  if (!order.sent || !order.batch?.length) return;
  const removed=[],remaining=[];
  for (const line of order.batch) {
    const item=items.find(i=>i.guid===line.item);
    if (item && item.wcid!==line.wcid) return;
    (item ? remaining:removed).push(line);
  }
  if (removed.length && count(items,273)===order.coins+removed.reduce((sum,b)=>sum+b.price,0))
    return {removed,remaining};
}

export function confirmed(order, { stats, items, pose, host }) {
  switch (order.kind) {
    case "shop": return order.opened && host.TryGetVendorState(order.guid)?.vendorGuid === order.guid;
    case "buy": return order.stamina || order.ration || order.quoted != null ? !!(order.sent && order.quoted>0 &&
      order.coins-count(items,273)===order.quoted && count(items,order.wcid)===order.before+(order.amount ?? 1)) :
      count(items,273)<order.coins && count(items,order.wcid)>=order.before+(order.amount ?? 1);
    case "cook": return rationConfirmed(order,items);
    case "journal": return !!order.sent && items.length>0 && !items.some(i=>i.guid===order.item) &&
      brokerStatus(host)?.active===true;
    case "charge": return charged(order,items,host);
    case "study": return items.length>0 && !items.some(i=>i.guid===order.item) &&
      !!host.TryGetKnownSpells?.().includes(order.spell);
    case "sell": return order.batch ? receipt(order,items)?.remaining.length===0 :
      order.quoted != null ? !!(order.sent && order.quoted>0 && count(items,273)===order.coins+order.quoted &&
        !items.some(i=>i.guid===order.item)) :
      (order.focusNote ? order.sent && order.wcid===2626 && count(items,273)===order.coins+50000
      : count(items, 273) > order.coins) && !items.some(i => i.guid === order.item);
    case "cram": return items.some(i => i.guid === order.item && i.wcid === order.wcid && i.containerId === order.pack);
    case "merge": return items.find(i => i.guid === order.dst)?.stackSize === order.dstSize + order.amount &&
      (items.find(i => i.guid === order.src)?.stackSize ?? 0) === order.srcSize - order.amount;
    case "raise": return stats[order.group][order.id]?.ranks > order.before;
    case "train": return stats.skills?.[order.id]?.training>=2 &&
      host.TryGetSkillCredits?.()===order.beforeCredits-order.cost;
    case "equip": return items.some(i => i.guid === order.item && i.equipMask === order.mask &&
      (!order.wcid || i.wcid === order.wcid));
    case "removeHead": return items.some(i => i.guid === order.item && i.wcid === order.wcid &&
      fitsSlot(i,order.mask ?? order.next?.mask ?? 1) && !i.equipMask);
    case "unwear": return items.some(i => i.guid === order.item && trinket(i) && !i.equipMask);
    case "door": return !!(host.TryGetObjectState(order.guid) & 4);
    case "talk":
      if (order.broker) return bonusReceipt(order,stats);
      if (order.contract) return guardConfirmed(order,stats) ?? (order.contract.report ? !!order.answered && !!order.rewarded &&
        stats.totalXp > order.before : !!order.accepted);
      if (order.quest === "polarStart") return !!order.accepted;
      if (order.quest === "mukkirStart") return !!order.accepted;
      if (order.quest === "mukkirReward") return !!order.answered && stats.totalXp > order.before && !!order.rewarded;
      if (order.quest === "polarReward") return !!order.answered && stats.totalXp > order.before;
      return order.quest === "exitOffer" ? items.some(i => i.wcid === 29335) : !!order.answered;
    case "exchange": return !items.some(i => i.guid === order.item) && items.some(supplyKey);
    case "unlock": return !items.some(i => i.guid === order.item) || host.GetGroundContainerId() === order.guid;
    case "open": return host.GetGroundContainerId() === order.guid;
    case "retrieve": return items.some(i => i.guid === order.item && (order.quest === "denLoot"
      ? i.wcid === 28763 && i.name === "Lorca Sammel's Necklace" : trinket(i)));
    case "give":
      if (order.trade?.trophy) return !!order.sent && !!order.rewarded && order.award>=order.trade.xp &&
        stats.totalXp>=order.before+order.award && items.length>0 && !items.some(i=>i.guid===order.item);
      if (order.trade) return !!order.rewarded && stats.totalXp >= order.before + order.trade.xp &&
        items.length > 0 && !items.some(i => i.guid === order.item);
      if (order.quest === "necklace") return !items.some(i => i.guid === order.item) &&
        !!order.rewarded && stats.totalXp >= order.before + 30000;
      return !items.some(i => i.guid === order.item) &&
      (order.quest === "earlyExit" ? !!order.arrived : !!order.rewarded || stats.totalXp >= order.before + 1000);
    case "portal": return order.surface ? order.sent && exitArrival(pose,order.arrived,order.surface) :
      order.expected ? !!order.arrived && pose?.objCellId >>> 16 === order.arrived >>> 16 &&
      (!order.dungeon || isEnvCellId(pose.objCellId) === isEnvCellId(order.arrived)) &&
      ((order.arrived >>> 16 === order.expected && (!order.dungeon || isEnvCellId(order.arrived))) ||
        nearEntrance(pose,order.entrances))
      : !!order.arrived || distance(order.from, pose) > 12;
    case "travel": return !!order.expected && order.destination >>> 16 === order.expected &&
      pose?.objCellId >>> 16 === order.expected;
    case "show": return !!order.rewarded && stats.totalXp >= order.before + order.expectedXp &&
      items.some(i => i.wcid === order.wcid && (!order.item || i.guid===order.item));
    case "attune": return !!(order.sent && order.attuned && order.guid && order.wcid===509 &&
      order.stone?.objCellId && pose?.objCellId && !isEnvCellId(pose.objCellId) &&
      distance(order.stone,pose)<=6);
    case "tie": return !!(order.sent && order.linked && !order.refused && order.guid &&
      (order.slot ? order.link?.wcid===order.wcid : order.stone?.objCellId));
    case "portal-recall": return !!order.sent && !!order.destination &&
      order.destination>>>16===pose?.objCellId>>>16 && sameLanding(pose,order.landing) &&
      distance(order.from,pose)>12;
    case "recall": return !!order.destination && !!pose?.objCellId && !isEnvCellId(pose.objCellId) &&
      (!order.spell || order.fallback || order.sent && sameLanding(order.landing,pose)) &&
      pose.objCellId >>> 16 === order.destination >>> 16 && distance(order.from, pose) > 12;
    default: return false;
  }
}

export function transactions(c) {
  const { memory: m, emit, bot: { host: h } } = c;
  const owner = "cybernetic";
  let failed;
  // Optional work can yield its place before we change stance or claim
  // an item. An acknowledgement is still required for every issued order.
  function eligible(order) {
    return !!order && !(m.cooldown[order.key] > c.now) &&
      !(failed?.until>c.now && failed.key===order.key && failed.kind===order.kind &&
        failed.item===order.item && !order.restore && !order.restoring && !order.huntRestore && !order.quest);
  }
  c.message = (text,channel) => {
    if (c.research) hearContract(c, text, channel);
    const p = m.pending;
    if (p?.broker) hearBonus(c,text,channel);
    if (channel===7 && p?.kind==="attune" && p.sent &&
        text.trim()==="You have attuned your spirit to this Lifestone. You will resurrect here after you die.")
      p.attuned=true;
    if (channel===7 && p?.kind==="tie" && p.sent && !p.refused &&
        text.trim()==="You have successfully linked with the "+(p.slot ? "portal.":"life stone."))
      p.linked=true;
    if (p?.kind === "door" && /^The door is locked!$/i.test(text.trim())) p.locked = true;
    if (p?.kind === "talk" && text.startsWith(p.name + " tells you,")) p.answered = true;
    if (p?.quest === "polarStart" && /^Alessandro Mardor tells you,.*polardillo/i.test(text)) p.accepted = true;
    if (p?.quest === "mukkirStart" && /^Royal Guard tells you,.*mukkir/i.test(text)) p.accepted = true;
    if (p?.quest === "mukkirReward" && /You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
    const nest = m.nest && !m.nest.ended && m.quests.mukkirStart &&
      /^You have killed (\d+) (?:Small Fledgling Mukkirs?|Small Mukkir Fledglings?)\b/i.exec(text);
    if (nest && +nest[1] > m.nest.count && +nest[1] <= 15) {
      m.nest.count = +nest[1];
      m.nest.last = c.now;
      emit("task-count", { task: "mukkir", count: m.nest.count });
    }
    const credit = m.polar && /^You have killed (\d+) Polardillos?\b/i.exec(text);
    if (credit) {
      const count = Number(credit[1]);
      if (count > m.polar.count && count <= 10) {
        m.polar.count = count;
        m.polar.last = c.now;
        emit("task-count", { count });
      }
    }
    if (c.expedition?.warden && m.trip?.phase === "hub" && !m.trip.verified &&
        (p?.quest === "warden-"+c.expedition.id || c.now - m.trip.heard < 12000) &&
        (c.expedition.id==="helm" &&
          /^Warden tells you,.*(?:Halls of (?:the )?Helm|Guardian of the Helm|Superior Helmet|Fiery Shield)/i.test(text) ||
         c.expedition.id==="staff" &&
          /^Warden tells you,.*(?:43\.9N 25\.1E|Banderling Bandits|Quarter Staff of Fire)/i.test(text))) {
      m.trip.verified = true;
      emit("warden-verified", { id: c.expedition.id });
    }
    if (p?.kind === "show" && p.sent) {
      const award=/^You['’]ve earned ([\d,]+) experience\.?$/i.exec(text.trim());
      if (award && Number(award[1].replaceAll(",",""))>=p.expectedXp) p.rewarded=true;
    }
    if (p?.kind === "give") {
      const award=/^You['’]ve earned ([\d,]+) experience\.?$/i.exec(text.trim());
      if (p.trade?.trophy && p.sent && award) {
        const amount=Number(award[1].replaceAll(",",""));
        if (Number.isSafeInteger(amount) && amount>=p.trade.xp) {
          p.award=amount;
          p.rewarded=true;
        }
      } else if (!p.trade?.trophy && /You.ve earned [\d,]+ experience/i.test(text)) p.rewarded=true;
    }
  };
  function issue(order) {
    if (m.pending || !eligible(order) || h.snap.busy || h.snap.castBusy) return false;
    if (order.quest === "earlyExit" && m.exitReadyAt > c.now) return false;
    if (order.focusNote && (order.kind!=="sell" || order.wcid!==2626 || !order.item ||
        m.trophies?.[10844]?.note!==order.item || m.trophies[10844].redeemSent)) return false;
    if (order.batch) {
      if (order.kind!=="sell" || order.focusNote || !order.batch.length || order.batch.length>8 ||
          !c.research?.trade || !h.TryGetPlayerInventory || c.vendor!==order.guid) return false;
      const current=shopOrder(h,order.guid,h.TryGetPlayerInventory(),m,null,order.key,c.kitUses,false,c.research.trade);
      if (!current?.batch || current.coins!==order.coins || current.quoted!==order.quoted ||
          JSON.stringify(current.batch)!==JSON.stringify(order.batch)) return false;
    }
    if (order.kind === "train" && (c.stats.skills?.[order.id]?.training!==1 ||
        h.TryGetSkillCredits?.()!==order.beforeCredits || !(order.beforeCredits>=order.cost))) return false;
    const usesItem = order.kind !== "raise" && order.kind !== "train";
    if (usesItem && !h.tryClaimItemAction(owner)) return false;
    const { kind, guid, item, group, id, cost, mask } = order;
    const request = {
      shop: () => h.UseObject(guid),
      buy: () => h.BuyFromVendor(guid, [{ itemGuid: item, amount: order.amount ?? 1 }]),
      cook: () => sendRation(c,order),
      charge: () => sendCharge(c,order),
      study: () => h.UseObject(item),
      journal: () => h.UseObject(item),
      sell: () => h.SellToVendor(guid, (order.batch || [{item}]).map(i=>({
        itemGuid:i.item, amount:order.noteSell ? order.amount : 1,
      }))),
      merge: () => h.MergeStacks(order.src, order.dst, order.amount),
      cram: () => h.MoveItemToContainer(item, order.pack, 0),
      equip: () => h.SetWielded(item, mask),
      removeHead: () => h.UnwieldItem(item),
      unwear: () => h.UnwieldItem(item),
      train: () => h.TrainSkill(id,cost),
      raise: () => h[{ skills: "RaiseSkill", attributes: "RaiseAttribute", vitals: "RaiseVital" }[group]](id, cost),
      give: () => h.GiveObject(guid, item, 1),
      talk: () => h.UseObject(guid),
      attune: () => h.UseObject(guid),
      door: () => h.UseObject(guid),
      portal: () => h.UseObject(guid),
      travel: () => h.UseObject(guid),
      show: () => h.GiveObject(guid, item, 1),
      exchange: () => h.GiveObject(guid, item, 1),
      unlock: () => h.UseItemOnTarget(item, guid),
      open: () => h.UseObject(guid),
      retrieve: () => h.MoveItemToContainer(item, h.GetPlayerId(), 0),
      tie: () => h.CastSpellAt(guid,order.spell),
      "portal-recall": () => h.CastSelf(order.spell),
      recall: () => order.spell ? h.CastSelf(order.spell) : h.RecallToLifestone(),
    };
    let sent;
    try {
      if (c.execution?.handoff) c.bot.router?.settleArrival?.();
      sent = request[kind]();
    } catch (err) {
      if (usesItem) h.releaseItemAction(owner);
      throw err;
    }
    // The server preserves the last recallable portal on a NoRecall
    // crossing. Otherwise forget it until we verify the new landing.
    if (sent && m.portalLinks?.last && (kind==="portal" || kind==="travel") &&
        !(h.TryGetObjectIntProperty?.(guid,111)&0x20)) delete m.portalLinks.last;
    if (order.focusNote && sent) Object.assign(m.trophies[10844],{redeemSent:true,redeemBase:order.coins});
    if (order.trade && sent) (m.submitted ??= {})[order.quest] = true;
    if (order.quest === "necklace" && sent) m.necklaceGiven = true;
    if (kind==="show" && sent && c.expedition?.camp && m.trip) m.trip.offered=true;
    if (kind === "unwear" && sent) {
      m.triedCharm = true;
      m.restoreCharm = item;
    }
    if (kind === "recall") {
      // A scheduled dungeon return has its own attempt and site limits.
      // Keep the cooldown for rescuing a stranded walk independent.
      if (!order.returnTrip) {
        // Preserve the travel delay for ordinary errands. Using the
        // town network must not consume the one emergency exit.
        if (order.network || order.supplier || order.buyer || order.report || order.note) m.rescueAfter ??= m.recallAfter ?? 0;
        else m.rescueAfter=c.now+900000;
        m.recallAfter=c.now+900000;
      }
      if (sent && c.bot.loot) c.bot.loot.deferNewCorpses = true;
    }
    m.pending = { ...order, at: c.now, sent };
    if (sent) c.execution?.command?.();
    else c.execution?.count?.("rejected");
    if (sent && order.spell && ["tie","portal-recall","recall"].includes(kind)) {
      const mana=c.stats.vitals?.[5]?.current;
      if (Number.isInteger(mana) && mana>0) m.pending.manaBefore=mana;
    }
    emit("issue", m.pending);
    return sent;
  }
  function reconcile(pose, items) {
    const p = m.pending;
    if (!p) return;
    if (p.manaBefore && !p.fallback) {
      // Regeneration can tick before casting or during portal space.
      // Record the first visible debit, never the net change on landing.
      const mana=c.stats.vitals?.[5]?.current;
      if (Number.isInteger(mana) && mana>=0 && p.manaAfter==null) {
        if (mana>=p.manaBefore) p.manaBefore=mana;
        else p.manaAfter=mana;
      }
    }
    const sold=p.kind==="sell" && p.batch && receipt(p,items);
    const ok = p.batch ? !!sold && (!sold.remaining.length || c.now-p.at>=8000) :
      confirmed(p,{stats:c.stats,items,pose,host:h});
    if (!ok && p.kind==="cook") rationPrompt(c,p,items);
    if (!ok && p.kind==="charge" && p.sent && !p.examined &&
        !items.some(i=>i.guid===p.item) && items.some(i=>i.guid===p.guid && trinket(i)) &&
        !h.snap.busy && c.now-p.at>=500 && h.RequestId) {
      p.examined=true;
      h.RequestId(p.guid);
    }
    // A failed magical return must not strand a traveller. Do not
    // replay the spell or move after an unrecognised teleport.
    if (!ok && p.kind==="recall" && p.spell && !p.spellOnly && !p.fallback && !p.destination &&
        (!p.sent || p.refused || c.now-p.at>=8500) && pose?.objCellId &&
        distance(p.from,pose)<3 && c.now-p.at<16000 && h.RecallToLifestone) {
      if (h.snap.busy || h.snap.castBusy) return;
      if (h.snap.combatMode!==1) {
        if (!p.peaceAt || c.now-p.peaceAt>=1000) { h.ChangeCombatMode(1); p.peaceAt=c.now; }
        return;
      }
      emit("magic-fallback",{spell:p.spell,duration:c.now-p.at});
      m.cooldown["spell:"+p.spell]=c.now+300000;
      p.at=c.now;
      p.refused=false;
      p.fallback=true;
      p.sent=h.RecallToLifestone();
      return;
    }
    if (!ok && p.kind === "door" && p.sent && !p.locked && !p.examined && h.RequestId &&
        c.now - p.at >= 1200 && c.now - p.at < 3000 && !h.snap.busy && !h.snap.castBusy &&
        (h.TryGetObjectDescFlags?.(p.guid) & 0x1000)) {
      p.examined = true;
      h.RequestId(p.guid);
    }
    const wait = p.spell && p.refused ? 1500 :
      p.kind === "portal" && p.refused && !p.arrived ? 2000 : p.kind === "door" ? 3000 :
      p.kind === "talk" && p.broker ? 30000 :
      p.kind==="travel" && p.returnTrip && !p.destination ? 8500 :
      (p.kind === "portal" || p.kind === "recall" || p.kind === "travel" || p.quest === "earlyExit") ? 20000 : 8000;
    // Holtburg published the destination one snapshot before the XP grant.
    // Hold the next order until it settles. A missing reward must not cause
    // an accomplished transfer to be sent again.
    if (ok && p.quest === "earlyExit" && m.lastXp <= p.before && c.now - p.at < wait) return;
    if (ok && p.kind==="give" && p.expectedNote && !items.some(i=>i.wcid===p.expectedNote) &&
        c.now-p.at<Math.min(4000,wait)) return;
    if (!ok && p.sent && !(p.kind === "door" && p.locked) && c.now - p.at < wait) return;
    h.releaseItemAction(owner);
    m.pending = null;
    if (c.execution?.recovery && p.key) {
      if (ok) failed=null;
      else if (failed?.key===p.key && failed.kind===p.kind && failed.item===p.item &&
          c.now-failed.at<120000) {
        c.execution.count("repeatedOrders");
        failed.at=c.now;
        failed.n++;
      } else failed={key:p.key,kind:p.kind,item:p.item,at:c.now,n:1};
    }
    if (p.broker) brokerResult(c,p,ok);
    if (p.kind==="equip" && (p.huntHand || p.huntRestore)) {
      if (ok && p.huntHand) m.huntHand=p.huntHand;
      if (ok && p.huntRestore) delete m.huntHand;
      if (!ok) m.cooldown[p.key]=c.now+120000;
      c.emit("hunt-weapon",{wcid:p.wcid,damageType:p.huntHand?.damageType,
        restore:!!p.huntRestore,confirmed:ok});
    }
    if (p.batch && p.sent && (!ok || sold.remaining.length)) {
      const site=m.markets?.[p.key];
      if (site) {
        const refused=site.refused ??= {};
        for (const [k,t] of Object.entries(refused)) if (t<=c.now) delete refused[k];
        for (const line of (sold?.remaining || p.batch))
          if (items.some(i=>i.guid===line.item && i.wcid===line.wcid)) refused[line.item]=c.now+1800000;
      }
    }
    if (ok && (p.stamina || p.kind==="cook")) rememberSupply(m,p,items);
    if (p.refill || p.kind==="charge") {
      m.chargeAfter=c.now+1800000;
      if (ok && p.kind==="charge") delete m.triedCharm;
    }
    if (ok && p.focusNote && m.trophies?.[10844]?.note===p.item) m.trophies[10844].credited=true;
    if (ok && (p.noteBuy || p.noteSell)) {
      const ledger = (m.noteLedger ??= { bought: 0, sold: 0, faceBought: 0, faceSold: 0, fees: 0, trades: 0 });
      ledger.trades++;
      if (p.noteBuy) { ledger.bought++; ledger.faceBought += p.noteFace || 0; ledger.fees += p.noteFee || 0; }
      if (p.noteSell) { ledger.sold++; ledger.faceSold += p.noteFace || 0; m.noteBuyAfter = c.now + NOTE_BUY_AFTER_SELL_MS; }
      ledger.cash = count(items, 273);
      ledger.noteTotal = noteTotalFace(items);
      ledger.at = c.now;
      emit("note-trade", { action: p.noteSell ? "sell" : "buy", wcid: p.wcid, face: p.noteFace,
        fee: p.noteFee, cash: ledger.cash, noteTotal: ledger.noteTotal, trades: ledger.trades });
    }
    if (p.kind==="give" && p.trade?.trophy) trophyResult(c,p,ok,items);
    if (p.spell && ["tie","portal-recall","recall"].includes(p.kind)) {
      const tie=p.kind==="tie";
      if (tie && ok) {
        if (p.slot) (m.portalLinks ??= {})[p.slot]={...p.link,at:c.now};
        else {
          m.magicLink={...p.stone,wcid:p.wcid,at:c.now};
          // A newly verified spell link opens a faster route out of
          // town. Only trim an errand delay, never a rescue or failure.
          if (m.rescueAfter<=c.now && m.recallAfter>c.now+120000)
            m.recallAfter=c.now+120000;
        }
      }
      if (!ok) {
        m.cooldown["spell:"+p.spell]=c.now+300000;
        // A successful cast followed by a different landing invalidates
        // the link. A fizzle alone says nothing about its destination.
        if (p.destination && !p.fallback) {
          if (p.slot && m.portalLinks) delete m.portalLinks[p.slot];
          else if (!p.slot) delete m.magicLink;
        }
      }
      emit(tie ? "magic-link":"magic-recall",{ok:ok && !p.fallback,spell:p.spell,
        slot:p.slot,wcid:p.wcid,duration:c.now-p.at,destination:p.destination,fallback:p.fallback,
        ...(p.manaAfter!=null && {manaBefore:p.manaBefore,manaAfter:p.manaAfter,
          manaDrop:p.manaBefore-p.manaAfter,conversion:c.life?.conversion?.current})});
    }
    if (p.kind === "talk" && p.quest?.startsWith("warden-") && m.trip) {
      m.trip.spoken = true;
      if (ok) m.trip.heard = c.now;
    }
    if (p.kind === "show" && m.trip) {
      // A missing acknowledgement is not permission to hand it over again.
      m.trip.shown = true;
      m.trip.paid = ok;
      if (c.expedition?.camp) emit("trophy-result",{wcid:p.wcid,recipient:c.expedition.warden,
        submitted:!!p.sent,confirmed:ok,shown:ok,listedXp:p.expectedXp,xp:ok ? p.expectedXp:0});
      if (ok) m.metrics.rewards++;
    }
    emit(ok ? "confirmed" : "unconfirmed", { key: p.key, kind: p.kind, duration: c.now - p.at,
      ...(p.kind==="recall" && p.rescue && {rescue:true,interior:!!p.interior,
        repeatRescue:p.repeatRescue || undefined}),
      ...(p.magic && {magic:p.magic,wcid:p.wcid,amount:p.amount,quoted:p.quoted}),
      ...(p.kind==="study" && {spell:p.spell,wcid:p.wcid}),
      ...(p.kind==="charge" && {wcid:p.wcid,mana:p.mana}),
      ...(p.kind === "buy" && ok && { spent: p.coins - count(items, 273), added:count(items,p.wcid)-p.before }),
      ...(p.kind==="buy" && !p.magic && {wcid:p.wcid,before:p.before,reserveKit:p.reserveKit,armor:p.armor,
        amount:p.amount,quoted:p.quoted,projected:p.projected}),
      ...((p.noteBuy || p.noteSell) && {noteBuy:!!p.noteBuy,noteSell:!!p.noteSell,noteFace:p.noteFace,
        noteFee:p.noteFee,noteFeePct:p.noteFeePct,noteBreakEven:p.noteBreakEven}),
      ...((p.stamina || p.ration || p.kind==="cook") && {wcid:p.wcid,amount:p.amount,quoted:p.quoted,
        stamina:p.stamina,ration:p.ration,projected:p.projected,chance:p.chance}),
      ...(p.kind === "sell" && ok && {wcid:sold?.removed[0].wcid ?? p.wcid,received:count(items,273)-p.coins}),
      ...(sold && {sold:sold.removed.map(i=>i.wcid),rejected:sold.remaining.length,
        subtotal:sold.removed.reduce((sum,line)=>sum+line.price,0)}),
      ...(p.upgrade && { wcid: p.wcid, mask: p.mask, before: p.before, value: p.value, skill: p.skill,
        ...(p.hand && {hand:p.hand}) }) });
    if (p.rollback) {
      if (!ok) {
        delete m.headChange;
        m.cooldown.headChange=c.now+900000;
      }
      return;
    }
    if (p.kind === "removeHead" && ok) {
      if (p.next.awaken && m.dormant) delete m.dormant[p.item];
      m.headChange = { previous: { item: p.item, wcid: p.wcid, mask:p.mask }, next: p.next };
      if (p.next.rest) m.headChange.parts=[];
    }
    if (p.change || p.restore) {
      if (ok && p.change && p.mask === 1 && !p.awaken) m.headUpgradeAt = c.now;
      if (!ok) m.cooldown.headChange = c.now + 900000;
      if (ok && p.change && p.rest?.length) {
        m.headChange.parts.push({item:p.item,wcid:p.wcid,mask:p.mask});
        const [next,...rest]=p.rest;
        m.headChange.next={...next,rest};
      } else if (ok || p.restore) delete m.headChange;
      else if (m.headChange) m.headChange.restore = true;
    }
    if (p.upgrade) {
      if (ok) m.metrics.upgrades = (m.metrics.upgrades || 0) + 1;
      else {
        if (!p.change) m.cooldown[p.key] = c.now + 900000;
        return;
      }
    }
    if (p.kind==="attune") {
      if (ok) {
        m.returnPoint={...pose,at:c.now};
        // Changing the resurrection point does not move the spell
        // link. Require a fresh targeted tie before any magical return.
        delete m.magicLink;
        delete m.magicReturnAt;
      }
      emit("stone-attunement",{town:p.town,ok,wcid:p.wcid,stamina:c.stats.vitals[3].current});
      return c.finish(ok ? "success":"failure");
    }
    if (p.kind === "door") {
      // A later visit should get its own approach attempts. Keep the
      // lifetime failure count, but expire the previous visit's streak.
      const previous = m.places[p.key];
      if (previous && p.at - previous.at >= 120000) previous.streak = 0;
      record(m, p.key, ok ? "success" : "unconfirmed", c.now - p.at);
      if (!ok && p.appraisedOpen && !p.locked) {
        // Don't toggle an appraised open door shut. Let the existing
        // walk test the passage briefly, with normal physics still on.
        const row = m.places[p.key];
        row.checkUntil = c.now + 6500;
        row.avoidUntil = m.cooldown[p.key] = c.now + 120000;
        emit("door-check", { guid: p.guid, edge: p.edge, until: row.checkUntil });
        return;
      }
      if (!ok && (p.locked || m.places[p.key].streak >= 3)) {
        if (p.locked) m.cooldown[p.key] = c.now + 120000;
        if (c.variant === "adaptive" && c.goal?.kind === "leave") m.cooldown[p.key] = c.now + 30000;
        if (c.expedition && m.trip?.phase === "hub") m.cooldown[p.key] = c.now + 20000;
        if (p.locked) m.places[p.key].lockedUntil = m.cooldown[p.key];
        if (p.edge) (m.edges ??= {})[p.edge] = m.cooldown[p.key];
        emit("door-blocked", { key: p.key, edge: p.edge, until: m.cooldown[p.key], locked: p.locked });
        c.finish("blocked");
        c.blockedDoor?.(p);
        return;
      }
    }
    if (!ok) {
      if (p.kind === "shop" && p.viaDoor && c.goal?.key === p.key) {
        // An unanswered approach can still leave another door available.
        // Stop that move before the ordinary entrance planner resumes.
        h.StopCompletely?.();
        emit("shop-approach-ended", { key:p.key, door:p.viaDoor, reached:isEnvCellId(pose?.objCellId) });
        return;
      }
      // NPC dialogue can still be in progress as a gift appears in the pack.
      // Retry once, through follow()'s live checks, only for the original item.
      if (p.kind === "give" && !p.trade && p.quest !== "necklace" && !p.arrived && !p.rewarded && c.goal?.key === p.key &&
          !c.goal.retried && items.some(i => i.guid === p.item)) {
        c.goal.retried = true;
        m.cooldown[p.key] = c.now + 2000;
        emit("retry", { key: p.key, kind: p.kind });
        return;
      }
      m.cooldown[p.key] = c.now + (p.kind==="cook" || p.kind==="charge" ? 1800000 : p.kind === "door" ? 1500 :
        p.kind==="journal" ? 1800000 : ["train","study","tie","portal-recall"].includes(p.kind) ? 600000 : 15000);
      // Only back off identical optional failures. Never defer restoration,
      // a retreat, a quest receipt or a different weapon behind a failed swap.
      if (failed?.n>=2 && ["equip","cram","merge"].includes(p.kind) &&
          !p.restoring && !p.restore && !p.huntRestore && !p.quest && !m.magicSwap && !m.headChange)
        failed.until=c.now+Math.min(60000,failed.n*15000);
      if (p.kind === "portal" && p.viaDoor && !p.refused && pose?.objCellId === p.from.objCellId &&
          c.goal?.key === p.key) return c.finish("blocked");
      if (p.inquiry || p.quest || p.expected || ["show", "shop", "buy", "sell"].includes(p.kind)) c.finish("failure");
      return;
    }
    acceptContract(c, p);
    if (p.kind==="train") emit("skill-trained",{id:p.id,spent:p.cost,credits:h.TryGetSkillCredits(),
      current:c.stats.skills[p.id].current});
    if (p.kind==="portal-recall" && m.dungeons) m.dungeons.confirmedLink=p.at;
    if (p.kind === "shop") c.vendor = p.guid;
    if (p.kind === "equip" && p.item === m.restoreCharm) delete m.restoreCharm;
    if (p.kind === "exchange") m.chestAfter = c.now + 4000;
    if (p.kind === "unlock") m.quests.pathUnlocked = true;
    if (p.kind === "retrieve" && h.GetGroundContainerId?.() === p.guid) h.CloseContainer?.(p.guid);
    if (p.quest === "polarStart") m.polar = { start: c.now, last: c.now, count: 0, deaths: 0, kills: 0 };
    if (p.quest === "polarReward") m.metrics.rewards++;
    if (p.quest === "mukkirReward" && m.nest) {
      m.metrics.rewards++;
      m.nest.ended = c.now;
      emit("task-end", { task: "mukkir", reason: "reward", kills: m.nest.kills, count: m.nest.count,
        duration: c.now - m.nest.start, xp: m.lastXp - m.nest.xp, reward: m.lastXp - p.before });
    }
    if (p.kind === "recall") {
      m.metrics.recalls = (m.metrics.recalls || 0) + 1;
      // A magical landing cannot prove the physical bind is still here.
      if (!p.spell || p.fallback) {
        m.returnPoint = { ...pose, at:c.now };
        // A confirmed physical field rescue can support one later
        // emergency. A refusal, magical landing or the extra rescue
        // itself never grants another exception.
        if (p.rescue && !p.interior && !p.repeatRescue && p.sent && p.at>=0 && p.at<=c.now)
          m.returnPoint.rescuedAt=p.at;
        if (m.magicLink && !sameLanding(m.magicLink,pose)) delete m.magicLink;
      } else {
        m.magicReturnAt=c.now;
        if (!p.returnTrip && !p.rescue && (p.network || p.buyer || p.supplier || p.report))
          m.recallAfter=c.now+180000;
      }
      // A rescued hunter may already be back beside a merchant. A
      // two-minute delay was enough to walk straight out of town.
      const trade=c.research?.trade && m.meleeBuild && m.quests?.earlyExit && !p.network;
      m.shopAfter = c.now + (p.supplier || p.buyer || p.note || trade ? 0 : 120000);
      if (p.buyer && !focusArrival(c,items,p.buyer,pose)) {
        m.saleAfter=c.now+3600000;
        m.saleVisit={key:p.buyer,until:c.now+120000};
      }
      if (p.supplier) {
        const stall=paidStall(c,p.supplier,pose);
        m.resupply = { key:p.supplier, until:c.now+240000, ...(stall && {stall}) };
      }
      m.exploreUntil = 0;
    }
    if (p.kind === "buy") m.metrics.purchases++;
    if (p.kind==="buy" && p.magic && p.wcid===136) m.magicPack=true;
    if (p.kind === "sell") m.metrics.sales+=sold?.removed.length ?? 1;
    if (p.kind === "merge") m.metrics.merges = (m.metrics.merges || 0) + 1;
    if (p.kind === "cram") m.metrics.packMoves = (m.metrics.packMoves || 0) + 1;
    if (p.kind === "raise") {
      m.metrics.raises++;
      if (p.unlock && p.group==="skills" && p.id===14) m.gearAfter=c.now+12000;
      if (p.group==="skills" && p.id===32 || p.practice) {
        m.practiceAfter=c.now+9000;
        m.practiceXp=m.lastXp;
      }
      c.confirmRaise?.(p);
      if (p.duringCombat) m.metrics.combatRaises = (m.metrics.combatRaises || 0) + 1;
    }
    if (p.kind === "give") m.metrics.rewards++;
    if (p.quest === "exitOffer") m.exitReadyAt = c.now + 1500;
    if (p.quest === "earlyExit") {
      m.metrics.exitXp = m.lastXp - p.before;
      m.metrics.exitMs = c.now;
    }
    if (p.quest && !["unlock", "open"].includes(p.kind)) m.quests[p.quest] = true;
    if (p.kind === "unlock" || p.kind === "open") return;
    // Spending an existing XP balance proves the actuator works. It must
    // not conceal a character that has stopped earning or reaching goals.
    progress(m, ["give", "portal", "buy", "sell", "exchange", "retrieve"].includes(p.kind));
    if (p.inquiry || p.quest || ["portal", "buy", "sell", "show"].includes(p.kind)) c.finish("success");
  }
  return { issue, reconcile, eligible };
}
