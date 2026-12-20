// Same host event tap for the full client and the small protocol page.
// Keep the host pumping while the kernel is stopped, even after losing pose.
import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { portalSpaceActive } from "../portal_gate.js";
import { fraction } from "./player_policy.js";

export function playerLogout(c, hazards, retreat) {
  const {host:h, kernel, router, combat}=c.bot;
  const session=h.s;
  let quiet, lastHp, attempted=false, nextPeace=0, status;
  function stopActions() {
    if (c.exiting) return;
    c.exiting=true;
    kernel.stop();
    combat.disengage();
    router.cancel();
  }
  function blocked(hp) {
    if (h.s!==session || !h.IsPlayerReady() || !h.snap?.pose ||
        Date.now()-h.snap.tMs>1500 || h.TryGetLastRecvAgeMs?.()>45000) return "unavailable";
    if (portalSpaceActive(h)) return "portal";
    if (h.TryGetPlayerPoseLive()?.isOnGround!==true) return "ungrounded";
    if (!(hp?.current>0)) return "no-health";
  }
  function pause(reason) {
    quiet=undefined;
    if (router.state==="WALK") router.cancel();
    return reason;
  }
  return {
    prepare(now) {
      if (h.s!==session) return "replaced";
      stopActions();
      const hp=h.TryGetPlayerStats()?.vitals?.[1];
      const hold=blocked(hp);
      if (hold) return pause(hold);
      if (kernel.operatorHeld) return pause("held");
      if (c.memory.pending || h.GetBusyState() || h.snap.castBusy) return pause("busy");
      if (h.GetCurrentCombatMode()>1 && now>=nextPeace) {
        nextPeace=now+2000;
        h.ChangeCombatMode(1);
      }
      const hit=hp?.current<lastHp;
      lastHp=hp?.current;
      const threats=hazards();
      if (!threats) return pause("observing");
      if (hit || combat.underAttack() || threats.length) {
        quiet=undefined;
        if (!attempted) {
          attempted=true;
          retreat();
        }
        return "threat";
      }
      if (fraction(hp)<.7) return pause("low-health");
      if (h.GetCurrentCombatMode()!==1) return pause("combat");
      if (router.state==="WALK") return pause("settling");
      quiet ??=now;
      return now-quiet>=1500 ? "clear" : "settling";
    },
    request() {
      if (status) return status;
      if (h.s!==session) return "replaced";
      stopActions();
      const hold=blocked(h.TryGetPlayerStats()?.vitals?.[1]);
      if (hold) return hold;
      // Ignore any roster observed before this request and never retry it.
      status="waiting";
      h.onEvent(({kind})=>{
        if (h.s!==session || status!=="waiting") return;
        if (kind===K.CHARACTER_LIST_RECEIVED) status="confirmed";
        if (kind===K.DISCONNECTED) status="disconnected";
      });
      if (!h.LogOffCharacter()) status="refused";
      return status;
    },
    get status() { return h.s===session ? status : "replaced"; }
  };
}

// Poll from the owner process so an emergency can shorten either phase.
// A timeout or a transport close is never a successful character logoff.
export async function finishPlayerLogout(page, checkpoint, urgent, {
  now=()=>performance.now(), sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
}={}) {
  const start=now();
  let reason="emergency";
  while (!urgent()) {
    reason=await page.evaluate(()=>{
      const bot=window.__bot;
      if (!bot || bot.host.s!==window.__sessionHandle) return "replaced";
      return bot.cybernetic.logout.prepare(performance.now());
    });
    if (["clear","held","replaced"].includes(reason) || now()-start>=13000) break;
    await sleep(250);
  }
  await checkpoint();
  const result=outcome=>({reason:urgent()?"emergency":reason,outcome});
  if (reason==="replaced") return result("replaced");
  let state=await page.evaluate(()=>{
    const bot=window.__bot;
    if (!bot || bot.host.s!==window.__sessionHandle) return "replaced";
    return bot.cybernetic.logout.request();
  });
  let deadline=now()+30000;
  while (state==="waiting") {
    if (urgent()) deadline=Math.min(deadline,now()+1000);
    if (now()>=deadline) return result("timeout");
    await sleep(200);
    state=await page.evaluate(()=>{
      const bot=window.__bot;
      if (!bot || bot.host.s!==window.__sessionHandle) return "replaced";
      const status=bot.cybernetic.logout.status;
      if (status==="confirmed") window.__hbLoggedOff=true;
      return status;
    });
  }
  return result(state);
}
