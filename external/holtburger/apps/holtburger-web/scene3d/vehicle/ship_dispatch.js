// Plan local warehouse moves in the order chosen on the bridge. Only one
// transfer runs at a time. The existing terminal owns each physical move,
// including reservations, cancellation and returning a suspended load.
import { resolvePortContainerSpec } from "./port_specs.js";

function nextMove(cargo, drop, pad) {
  const padId = drop.id;
  if (pad) {
    if (cargo.hasBic(pad.bic)) return { blocked: padId + " · Already aboard" };
    const slot = cargo.findFreeDeckSlot(pad.wcid);
    if (!slot) return { blocked: padId + " · No free deck slot" };
    return { padId, pad, slot, box: pad };
  }
  const box = cargo.findNextDischargeable(null, drop.wcid);
  if (!box) {
    const length = resolvePortContainerSpec(drop.wcid).sizeFt;
    return { blocked: cargo.count() ? `${padId} · No accessible ${length} ft box` : "Ship empty" };
  }
  return { padId, pad, slot: box, box };
}

function describe(move) {
  const { padId, box } = move;
  const type = resolvePortContainerSpec(box.wcid);
  return `${padId}  ${type.key === "40hc" ? "40HC" : type.sizeFt + "′"}  ${box.bic}`;
}

function planMoves(cargo, drops, bridge, ids) {
  const moves = [];
  const deck = ids.length > 1 ? cargo.copyForPlanning() : cargo;
  for (const padId of ids) {
    const pad = bridge.getPad(padId);
    const move = nextMove(deck, drops[padId], pad);
    if (move.blocked) return { blocked: move.blocked };
    if (moves.length && !!moves[0].pad !== !!pad) return { blocked: "Select pads in one direction" };
    const { bay, row, tier, brt } = move.slot;
    if (moves.length + 1 < ids.length) {
      // The next box can be below this one. For exports, reserve this
      // slot in the planning copy before finding the next free slot.
      const trial = pad ? deck.load(bay, row, tier, pad) : deck.unload(bay, row, tier);
      if (!trial.ok) return { blocked: trial.reason };
    }
    moves.push({ ...move, bic: move.box.bic, wcid: move.box.wcid, brt, label: describe(move) });
  }
  return { moves, loading: !!moves[0].pad, text: moves.map(m => m.label).join("\n") };
}

export function createShipDispatch(getMooredShip, getTerminal) {
  let cache = null;
  let active = null;

  // The HUD polls at frame rate. Repeat the deck search only when a
  // selection, ship, reservation or warehouse pad has changed.
  function preview(shipId, ids) {
    const ship = getMooredShip(shipId), terminal = getTerminal();
    if (!ship || !terminal || active || terminal.busy) return null;
    const drops = terminal.getLayout().warehouseDropPads, bridge = terminal.warehouseBridge;
    const { cargo } = ship;
    if (!ids.length || ids.length > 3 || ids.some((id, i) => !Object.hasOwn(drops, id) || ids.indexOf(id) !== i)) return null;
    if (cache && cache.cargo === cargo && cache.terminal === terminal && cache.drops === drops &&
        cache.revision === cargo.revision && ids.length === cache.ids.length &&
        ids.every((id, i) => id === cache.ids[i] && bridge.getPad(id) === cache.pads[i])) {
      return cache.plan;
    }
    const plan = { shipId, ...planMoves(cargo, drops, bridge, ids) };
    cache = { cargo, revision: cargo.revision, drops, terminal, ids: ids.slice(), pads: ids.map(id => bridge.getPad(id)), plan };
    return plan;
  }

  function stopAfterCurrent() {
    if (active) active.stopping = true;
    cache = null;
  }

  async function start(plan) {
    if (active || getTerminal()?.busy) throw new Error("Terminal busy");
    if (!plan?.moves || plan !== cache?.plan || plan !== preview(plan.shipId, cache.ids)) {
      throw new Error("Cargo changed · Check the preview");
    }
    const { cargo, terminal } = cache;
    cache = null;
    const run = { shipId: plan.shipId, index: 0, moves: plan.moves, stopping: false };
    active = run;
    try {
      let completed = 0;
      for (const move of run.moves) {
        if (run.stopping) break;
        if (getTerminal() !== terminal || getMooredShip(plan.shipId)?.cargo !== cargo) throw new Error("Ship left berth");
        if (terminal.busy) throw new Error("Terminal busy");
        const { padId } = move;
        const pad = terminal.warehouseBridge.getPad(padId);
        const drop = terminal.getLayout().warehouseDropPads[padId];
        const current = drop && nextMove(cargo, drop, pad);
        // Check identity too. A replacement can have the very same BIC.
        if (current?.box !== move.box || current.box.bic !== move.bic || current.box.wcid !== move.wcid ||
            current.slot.brt !== move.brt || pad !== move.pad) {
          throw new Error(`${padId} changed · Check the preview`);
        }
        run.index = completed;
        const name = pad ? "port-outbound-to-ship" : "port-import-to-warehouse";
        const result = await terminal.runScenario(name, { shipId: plan.shipId, padId });
        if (result?.stopped) return { stopped: true, completed };
        if (!result?.ok || (pad ? result.loadedBic : result.bic) !== move.bic) {
          throw new Error(`Check cargo at ${padId}`);
        }
        completed++;
      }
      return { completed, stopped: completed < run.moves.length };
    } finally {
      active = null;
    }
  }

  return { preview, start, stopAfterCurrent, get active() { return active; } };
}
