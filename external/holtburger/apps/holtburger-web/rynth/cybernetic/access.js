// ACE reports some portal refusals as system chat with a numeric
// WeenieError, even when UseDone also reports success. Never parse
// player chat or infer the reason for a timeout from its wording.
import { findPath } from "../indoor_router.js";
import { distance } from "./trail.js";

const reasons = new Map([
  [0x446,"quest-expired"], [0x474,"quest-required"],
  [0x4aa,"unavailable"], [0x4ab,"below-minimum"], [0x4ac,"above-maximum"],
  [0x591,"vitae"], [0x592,"age"],
]);

export function portalRefusal(code,run,order,goal,pose,now) {
  const reason = reasons.get(code);
  const target = order || goal;
  if (!reason || !run || run.signal || run.refusal || !["hub","approach"].includes(run.phase) ||
      target?.kind !== "portal" || target.dungeon !== run.lb || target.name !== run.gate.name ||
      target.wcid !== run.gate.wcid || !pose?.objCellId || pose.objCellId >>> 16 !== run.gate.objCellId >>> 16 ||
      distance(pose,run.gate) > 3.5 || order && (!order.sent || now-order.at > 5000)) return;
  return { code, reason, wcid:run.gate.wcid, at:now };
}

// Test a nearby quest contact only for a refused or unresponsive gate.
// Require one placement near the entrance, an unobstructed connection
// through at most one short passage, and an exact live counterpart.
export function gateContact(hub,gate,graph,live,excluded) {
  if (!hub?.contactRefs?.length || !graph?.has(gate.objCellId) || gate.objCellId >>> 16 !== hub.lb) return;
  const near = hub.contacts?.filter(p => Math.abs(p.z-gate.z) < 1 && distance(p,gate) <= 8);
  if (near?.length !== 1) return;
  const [p] = near;
  const path = findPath(graph,gate.objCellId,p.objCellId,{bodySized:true,excludeEdges:excluded});
  if (!path?.length || path.length > 4) return;
  const matches = live.filter(l => l.guid && l.kind === "other" && l.name === p.name && l.wcid === p.wcid &&
    l.objCellId === p.objCellId && distance(l,p) < 1);
  return matches.length === 1 ? matches[0] : undefined;
}
