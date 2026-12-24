// Intent comes from nearby objects, past outcomes and replies to our own
// actions. Names and dialogue stay in this session, outside the journal.
import { distance, tile } from "./planner.js";
import { progress } from "./memory.js";
import { discovery } from "./player_discovery.js";
import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { isEnvCellId } from "../nav_frame.js";

const textOf=s=>typeof s==="string" ? s.slice(0,1024).toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim() : "";
const mentions=(text,name)=>name.length>=3 && (" "+text+" ").includes(" "+name+" ");
const owner=(h,id)=>[2,3,44].some(k=>h.TryGetObjectInstanceIdProperty?.(id,k));
const idOf=p=>p.wcid+":"+tile(p);
const count=(items,wcid)=>items.reduce((n,i)=>n+(i.wcid===wcid?i.stackSize:0),0);

// Dialogue is untrusted. A request may precede seeing the item by several
// minutes. Resolve its noun against client names, never a list of templates.
const unsafe=/\b(exit|skip|leave|payment|coins?|money|trade|sell|pay|never|don t|not|instead|unless|either|or|keep|discard|destroy|drop)\b/;
const directive=/\b(?:bring|return|retrieve|give|deliver|drag|hand|fetch)\b.{0,64}\b(?:me|back)\b/;
const plural=word=>/[^aeiou]y$/.test(word)?word.slice(0,-1)+"ies":
  word+(/(?:s|sh|ch|x|z)$/.test(word)?"es":"s");
function requested(lines,name) {
  if (name.length<3 || name.length>96 || !lines.includes(name) && !lines.includes(plural(name)) ||
      unsafe.test(lines)) return;
  const noun=name.split(" ").at(-1);
  // All interpolated words pass through textOf (letters, numbers, spaces).
  const full="(?:"+name+"|"+plural(name)+")";
  const words=" "+lines+" ";
  const object="(?:(?:the |a |an |your |one )?"+name+"|one of (?:the|these|those) "+plural(name)+") ";
  const verb="(?:give|bring|return|drag|hand|deliver|retrieve|fetch)";
  if (new RegExp(" "+verb+" (?:me "+object+"|"+object+"(?:back )?(?:to|for) me )").test(words) ||
      new RegExp(" "+name+" (?:and )?"+verb+" (?:it|one) (?:back )?to me ").test(words))
    return "direct";
  if (new RegExp(" (?:bring|carry|take|send) back "+object+"(?!to |for )").test(words)) return "return";
  // "Lost Moon Crystals ... bring back one of those crystals." Require
  // the *full* name earlier. A bare noun cannot identify the object.
  const first=new RegExp(" "+full+" ").exec(words);
  if (!first || noun===name) return;
  // Do not resolve "those crystals" when two kinds have been described.
  const rest=words.replace(new RegExp(" "+full+"(?= )","g")," ");
  if (new RegExp(" (?!(?:these|those|the|this|that) )[^ ]+ (?:"+noun+"|"+plural(noun)+") ").test(rest)) return;
  const later=words.slice(first.index+first[0].length-1);
  const one="(?:one of (?:the|these|those) "+plural(noun)+"|one(?! of )|it|one of them)";
  if (new RegExp(" (?:bring back |bring me |return to me )"+one+" (?!to |for )").test(later) ||
      new RegExp(" "+verb+" "+one+" (?:back )?to me ").test(later))
    return "return";
}

// A bound item or an indirect reference needs independent evidence from
// the item itself. Only an explicit instruction naming this exact recipient
// counts. An inscription or an incidental mention is never authorization.
function namesRecipient(description,name,recipient) {
  const npc=textOf(recipient).replace(/^the /,"");
  if (npc.length<3 || !description || description.length>1024 || unsafe.test(textOf(description))) return false;
  const noun=name.split(" ").at(-1);
  const task=new RegExp("(?:^| )(?:return|give|bring|hand|deliver|take) (?:the |this |your )?(?:"+
    name+"|"+noun+"|it) (?:back )?to (?:the )?"+npc+"(?:$| so | for )");
  const sentences=description.split(/[.!?;\n]/).map(textOf);
  const instructions=sentences.filter(s=>/\b(return|give|bring|hand|deliver|take)\b.*\bto\b/.test(s));
  return instructions.length===1 && task.test(instructions[0]);
}

function eligible(h,i,contact,requestId) {
  if (!i.guid || !i.wcid || i.stackSize!==1 || i.value!==0 || i.equipMask!==0 ||
      i.validLocations!==0 || ![128,1024,2048].includes(i.itemType) || i.requiresBackpackSlot ||
      h.TryGetObjectWcid(i.guid)!==i.wcid || h.TryGetObjectName(i.guid)!==i.name) return false;
  const f=h.TryGetObjectDescFlags(i.guid),a=h.TryGetObjectAppraisal?.(i.guid);
  if (f==null || (f&0x31800109) || a && (!a.identifySuccess || a.guid!==i.guid) ||
      a?.spellBook?.length || a?.weaponProfile || a?.armorProfile) return false;
  const props=a?.properties;
  const read=(id,key)=>props?.ints?.[key] ?? props?.ints?.[id] ?? h.TryGetObjectIntProperty?.(i.guid,id);
  if (props?.bools?.Retained || props?.bools?.[91] || h.TryGetObjectBoolProperty?.(i.guid,91) ||
      props?.strings?.Inscription || props?.strings?.[7] || h.TryGetObjectStringProperty?.(i.guid,7) ||
      read(19,"Value") || read(9,"ValidLocations") || read(10,"CurrentWieldedLocation") ||
      read(188,"HeritageGroup") || read(257,"ItemAttributeLimit") || read(259,"ItemAttribute2ndLimit") ||
      h.TryGetObjectOwnershipInfo?.(i.guid)?.wielder) return false;
  const name=textOf(i.name),request=requested(contact.lines,name);
  if (!request) return false;
  const bindings=[i.attuned,i.bonded,read(114,"Attuned"),read(33,"Bonded")].filter(Boolean);
  const quest=props?.strings?.Quest || props?.strings?.QuestRestriction ||
    [33,37].some(id=>props?.strings?.[id] || h.TryGetObjectStringProperty?.(i.guid,id));
  if (!bindings.length && !quest && request==="direct") return true;
  if (bindings.some(n=>n!==1) || !props || i.itemType!==128) return false;
  const description=props.strings?.LongDesc ?? props.strings?.[16] ?? h.TryGetObjectStringProperty?.(i.guid,16);
  if (!description) requestId?.(i.guid);
  return namesRecipient(description,name,contact.name);
}

// Free all wasm boxes even if a stale book arrives for a different object.
function bookText(h,p) {
  const book=h.s?.playerBook?.();
  if (!book) return;
  let pages=[];
  try {
    if (book.objectGuid!==p.guid) return;
    pages=Array.from(book.pages || []);
    const text=pages.slice(0,4).map(page=>textOf(page.text)).join(" ").trim();
    if (!text && pages.length && !p.pageRequested && h.s.bookPageData) {
      p.pageRequested=true;
      h.s.bookPageData(p.guid,0);
    }
    return text;
  } finally {
    for (const page of pages) page.free?.();
    book.free?.();
  }
}

export function interactions(c,requestId) {
  const {bot:{host:h,combat},memory:m}=c;
  const model=discovery(c);
  const nearby=new Map(), contacts=new Map();
  const books=[];
  let denied;
  function portalHint(guid,key) {
    // One request budget covers the entire portal, including its description.
    const text=textOf(h.TryGetObjectStringProperty?.(guid,16));
    const at=m.places[key]?.at;
    if (text && at<=c.now && c.now-at<600000 && (!denied || denied.at<=at))
      denied={key,at,text,outcome:m.places[key].outcome};
    if (text && !books.includes(text)) {
      books.push(text);
      if (books.length>12) books.shift();
    }
  }
  // A refusal can give a short-lived reason to interrupt an otherwise
  // productive hunt. A name in the visible description must resolve to
  // just one neutral actor nearby. No dialogue or name leaves the session.
  function accessContact() {
    if (!denied || m.places[denied.key]?.at!==denied.at || m.places[denied.key].outcome!==denied.outcome ||
        m.lossAt>=denied.at || c.now<denied.at ||
        c.now-denied.at>=600000 || combat.locked || combat.underAttack()) return;
    let match;
    for (const p of nearby.values()) {
      if (p.action!=="talk" || !mentions(denied.text,textOf(h.TryGetObjectName(p.guid)))) continue;
      if (match) return;
      match=p;
    }
    if (match && distance(h.snap.pose,match)<=24) return match;
  }
  const attempted=m.handovers ??= {};
  const enquiries=m.enquiries ??= {};
  let items=[], choices=[], speaker, chest;
  const available=()=>h.TryGetPackRoom?.()?.freeItemSlots>4;
  function classify(guid,flags,type) {
    if (!Number.isInteger(flags) || flags & (8|0x200|0x2000|0x40000) ||
        h.ObjectIsPlayer(guid) || owner(h,guid)) return;
    if (type===128 && !(flags&0x1100211d)) return "take";
    if (!flags) return;
    if (flags&0x1000) return h.TryGetObjectBoolProperty?.(guid,3)===true ? "unlock" : undefined;
    if (type===16 && !(flags&16)) return "talk";
    if (flags&0x100 && h.s?.bookData && h.s?.playerBook) return "read";
    if ((flags&5)===5 && type!==16 && h.TryGetObjectBoolProperty?.(guid,3)!==true &&
        /\b(chest|coffer|cache)\b/i.test(h.TryGetObjectName(guid))) return "open";
    if ((flags&2) && !(flags&5) && [1,2,4].includes(type)) return "take";
  }
  function identify(guid,flags,type) {
    const action=classify(guid,flags,type);
    if (!action) return;
    const pos=h.TryGetObjectPosition(guid), wcid=h.TryGetObjectWcid(guid);
    if (!wcid || !pos?.objCellId || !(distance(h.snap.pose,pos)<=95)) return;
    const {objCellId,x,y,z}=pos;
    nearby.set(guid,{guid,wcid,objCellId,x,y,z,action,type});
  }
  function goal(p,kind,reason,weight,extra={}) {
    const key=kind+":"+idOf(p)+(extra.itemWcid?":"+extra.itemWcid:"");
    if (m.cooldown[key]>c.now || m.danger[tile(p)]>c.now) return;
    choices.push({g:{...p,kind,key,reason,interaction:true,enter:true,inquiry:kind==="take" || kind==="read",...extra},weight});
  }
  function delivery(contact) {
    if (!contact || contact.given) return;
    const matches=items.filter(i=>requested(contact.lines,textOf(i.name)));
    for (const item of matches) model.bind(idOf(contact),item.wcid);
    if (matches.length!==1 || !eligible(h,matches[0],contact,requestId)) return;
    const item=matches[0];
    if (count(items,item.wcid)!==1 || attempted[contact.wcid+":"+item.wcid]) return;
    return item;
  }
  function offer(npc,contact) {
    if (contact?.guid===npc.guid && contact.name===h.TryGetObjectName(npc.guid)) return delivery(contact);
  }
  // Never try a ring of keys. Require one plainly matching label and
  // the client's use-with check, then wait for the actual lock to change.
  function keyFor(p) {
    const door=textOf(h.TryGetObjectName(p.guid)).replace(/ (door|gate)$/,"");
    if (door.length<4) return;
    const keys=items.filter(i=>i.itemType===0x4000 && i.guid && i.wcid && i.equipMask===0 &&
      textOf(i.name)===door+" key" && h.CanUseWith?.(i.guid,p.guid)===true);
    if (keys.length===1 && !attempted["key:"+idOf(p)+":"+keys[0].wcid]) return keys[0];
  }
  function usefulInChest(p) {
    if (!available() || h.GetGroundContainerId?.()!==p.guid || !current(p)) return;
    for (const id of h.GetContainerContents?.(p.guid) || []) {
      const own=h.TryGetObjectOwnershipInfo?.(id);
      if (!id || own?.wielder || own?.container && own.container!==p.guid || h.ObjectIsPlayer(id)) continue;
      const wcid=h.TryGetObjectWcid(id);
      if (!wcid || count(items,wcid)>0) continue;
      const type=h.TryGetObjectIntProperty(id,1);
      const refreshment=(type===32 || h.TryGetObjectDescFlags(id)&0x8000) &&
        [2,4].includes(h.TryGetObjectIntProperty(id,89)) && h.TryGetObjectIntProperty(id,90)>0;
      if (refreshment || wantsLoot(id)) return {item:id,itemWcid:wcid};
    }
  }
  function close() {
    if (chest && h.GetGroundContainerId?.()===chest.guid) h.CloseContainer?.(chest.guid);
    chest=undefined;
  }
  function scan(inventory) {
    items=inventory;
    choices=[];
    if (chest && (c.now>chest.until || combat.underAttack() || !current(chest) ||
        h.GetGroundContainerId?.()!==chest.guid)) close();
    const idle=c.now-m.progress;
    const curiosity=Math.min(30,idle/6000);
    for (const [key,t] of contacts) if (c.now-t.at>900000) contacts.delete(key);
    model.observe(items);
    const tasks=model.active();
    const collecting=tasks.filter(t=>t.needed && !model.reportable(t,items));
    const contact=m.cooldown.accessLead>c.now ? undefined : accessContact();
    const visible=new Set();
    for (const p of nearby.values()) {
      const id=idOf(p), d=distance(h.snap.pose,p);
      if (items.some(i=>i.guid===p.guid)) continue;
      if (p.action==="talk") {
        visible.add(id);
        const t=contacts.get(id);
        if (t) delete t.departed;
        const prev=enquiries[id];
        const job=model.requestFor(id), response=model.responses[id];
        const retained=job?.wanted.some(w=>items.some(i=>i.wcid===w));
        const item=offer(p,t);
        if (item) goal(p,"give","requested",147,{item:item.guid,itemWcid:item.wcid});
        else if (model.reportable(job,items) && !(response?.retry>c.now))
          goal(p,"talk","report",140);
        else if (!t && !job?.needed && (!prev || prev.pending || c.now-prev.at>=900000)) {
          const lead=books.some(s=>mentions(s,textOf(h.TryGetObjectName(p.guid)))) ||
            [...contacts.values()].some(r=>mentions(r.lines,textOf(h.TryGetObjectName(p.guid))));
          const known=prev || response || m.places["talk:"+id]?.success;
          const hint=response?.hint && items.some(i=>i.wcid===response.hint);
          const repeat=retained?0:Math.min(60,15*(response?.repeats || 0));
          goal(p,"talk",lead?"mentioned":known?"recheck":"unfamiliar",
            (retained?134:lead?113:prev?.pending?100:hint?72:known?40:91)+curiosity-repeat,
            {...(retained && {retained:true}),...(!retained && lead && contact===p && {accessLead:true})});
        }
      } else if (p.action==="take" && available() && !items.some(i=>i.wcid===p.wcid)) {
        const request=collecting.find(t=>t.itemType===p.type && distance(t,p)<36);
        if (p.type===128 && wantsLoot(p.guid)) goal(p,"take","requested",130);
        else if (request) goal(p,"take","requested",130,{request:idOf(request)});
        else if (p.type===2 && d<18) {
          const mask=h.TryGetObjectIntProperty(p.guid,9);
          if (mask && !(mask&~0x307f21) && !items.some(i=>i.itemType===2 && (i.validLocations&mask)))
            goal(p,"take","empty-slot",83);
        }
      } else if (p.action==="read" && !m.places["read:"+id]?.success && d<40) {
        const directed=[...contacts.values()].some(t=>/\bread\b.*\b(signs?|books?)\b/.test(t.lines));
        goal(p,"read",directed?"mentioned":"unfamiliar",directed?87:43+curiosity);
      } else if (p.action==="unlock" && d<25) {
        const key=keyFor(p);
        if (key) goal(p,"unlock","matching-key",105,{item:key.guid,itemWcid:key.wcid});
      } else if (p.action==="open" && chest?.guid===p.guid) {
        const item=usefulInChest(p);
        if (item) goal(p,"retrieve","supplies",160,item);
        else close();
      } else if (p.action==="open" && !m.places["open:"+id]?.success && d<35 && available() &&
                 !h.GetGroundContainerId?.()) {
        goal(p,"open","supplies",55+curiosity);
      }
    }
    // A remembered position is a navigation hint only. Reacquire a live
    // neutral before making a new request, even after a long collection.
    for (const t of tasks) {
      const id=t.id;
      if (visible.has(id) || distance(h.snap.pose,t)>95 || model.responses[id]?.retry>c.now) continue;
      const offer=delivery(contacts.get(id));
      if (!model.reportable(t,items) && !offer && !t.wanted.some(w=>items.some(i=>i.wcid===w))) continue;
      const {objCellId,x,y,z}=t;
      const key="contact:"+id;
      if (!(m.cooldown[key]>c.now) && distance(h.snap.pose,t)>3)
        choices.push({g:{objCellId,x,y,z,key,kind:"contact",contact:id,enter:true},weight:123});
    }
  }
  // A remembered request can outlive the actual words. Without a known
  // target or live dialogue there is no way to identify a requested drop.
  // After a witnessed exit, a conversation with no identified item,
  // prey or source can still recognise a drop. It gives no direction
  // for the next outdoor step. Keep its words and original expiry.
  function leftInterior(cell) {
    for (const t of contacts.values())
      if (isEnvCellId(t.objCellId) && t.objCellId>>>16===cell>>>16) t.departed=true;
  }
  const actionable=t=>!t.needed && (t.wanted.length || t.prey.length || t.lead ||
    contacts.has(t.id) && !contacts.get(t.id).departed);
  const missing=t=>!t.needed && !model.targets(t).some(w=>items.some(i=>i.wcid===w));
  const lootTask=()=>model.active().some(actionable);
  function wantsLoot(guid) {
    const name=textOf(h.TryGetObjectName(guid)), wcid=h.TryGetObjectWcid(guid);
    if (!name || !wcid) return;
    let known=false;
    for (const [id,t] of contacts) if (requested(t.lines,name)) {
      known=true;
      if (!t.given) model.bind(id,wcid);
    }
    if (model.active().some(t=>t.wanted.includes(wcid))) return !items.some(i=>i.wcid===wcid);
    if (known) return false;
  }
  // Prefer a named objective only among already safe, visible targets.
  // Never choose a creature just because its name occurs in a story.
  function wantsHunt(guid) {
    const name=textOf(h.TryGetObjectName(guid));
    if (name.length<3 || name.length>96) return false;
    for (const [id,t] of contacts) {
      if (t.given || !enquiries[id]?.pending || !mentions(t.lines,name) ||
          items.some(i=>requested(t.lines,textOf(i.name))) || unsafe.test(t.lines)) continue;
      if (new RegExp("(?:^| )(?:(?:defeat|kill|slay|hunt) (?:the )?"+name+
          "|find (?:the )?"+name+" and (?:defeat|kill|slay) (?:it|them))(?: |$)").test(t.lines)) {
        model.bind(id,h.TryGetObjectWcid(guid),true);
        return true;
      }
    }
    return model.active().some(j=>!j.needed && !model.targets(j).some(w=>items.some(i=>i.wcid===w)) &&
      model.leads(j,h.TryGetObjectWcid(guid)));
  }
  function current(p) {
    const row=nearby.get(p.guid);
    if (!row || row.wcid!==p.wcid || row.action!==p.action || h.TryGetObjectWcid(p.guid)!==p.wcid ||
        classify(p.guid,h.TryGetObjectDescFlags(p.guid),h.TryGetObjectIntProperty(p.guid,1))!==p.action) return;
    return row;
  }
  function act(g,pose,issue) {
    const p=current(g);
    if (!p || idOf(p)!==idOf(g)) return c.finish("lost");
    if (distance(pose,p)>(g.kind==="take"?1.45:g.kind==="read"?1.55:2.6)) return false;
    if (combat.underAttack() || h.GetCurrentCombatMode()!==1) return true;
    const {guid,wcid,kind,key,reason,action}=g;
    const order={guid,wcid,kind,key,reason,action,interaction:true,id:idOf(g)};
    if (kind==="take") {
      if (!available() || !choices.some(({g:q})=>q.guid===guid && q.kind==="take" && q.request===g.request)) return c.finish("lost");
      issue({...order,request:g.request},()=>h.TakeObject(guid));
    } else if (kind==="unlock") {
      const key=keyFor(p);
      if (!key || key.guid!==g.item || key.wcid!==g.itemWcid) return c.finish("lost");
      issue({...order,item:key.guid,itemWcid:key.wcid},()=>{
        attempted["key:"+order.id+":"+key.wcid]=c.now+1;
        return h.UseItemOnTarget(key.guid,guid);
      });
    } else if (kind==="retrieve") {
      const candidate=chest?.guid===guid && usefulInChest(p);
      if (!candidate || candidate.item!==g.item || candidate.itemWcid!==g.itemWcid) return c.finish("lost");
      issue({...order,...candidate},()=>h.MoveItemToContainer(g.item,h.GetPlayerId(),0));
    } else if (kind==="give") {
      const t=contacts.get(order.id), i=offer(p,t);
      if (!i || i.guid!==g.item || i.wcid!==g.itemWcid) return c.finish("lost");
      issue({...order,item:i.guid,itemWcid:i.wcid},()=>{
        // A timeout, logout or death must not replay an ambiguous transfer.
        attempted[wcid+":"+i.wcid]=c.now+1;
        t.given=true;
        speaker={name:t.name,item:i.name};
        return h.GiveObject(guid,i.guid,1);
      });
    } else if (kind==="read") {
      // Match the client's ordinary use + book-data request.
      issue(order,()=>h.UseObject(guid) && h.s.bookData(guid)!==false);
    } else {
      if (h.CanUseObject?.(guid)===false || kind==="open" && h.GetGroundContainerId?.()) return c.finish("blocked");
      if (kind==="talk") {
        if (reason==="report" && !model.reportable(model.requestFor(order.id),items)) return c.finish("lost");
        const name=h.TryGetObjectName(guid);
        if (!name || name.length>96) return c.finish("lost");
        speaker={name,lines:""};
      }
      issue(order,()=>h.UseObject(guid));
    }
    return true;
  }
  function event(e) {
    const p=m.pending;
    if (!p?.interaction || p.interrupted || p.refused) return;
    if (e.kind===K.BOOK_UPDATED && p.kind==="read") p.updated=true;
    if (e.kind!==K.CHAT_RECEIVED || typeof e.text!=="string" || !speaker ||
        !["talk","give"].includes(p.kind) || !current(p) || h.TryGetObjectName(p.guid)!==speaker.name) return;
    if (p.kind==="give" && e.text.trim()==="You give "+speaker.name+" "+speaker.item+".") p.handed=true;
    // Directed replies can span several packets seconds apart.
    const prefix=speaker.name+" tells you,";
    if (e.u32!==3 || !e.text.startsWith(prefix)) return;
    p.answered=true;
    p.lastLine=c.now;
    if (p.kind==="talk") speaker.lines=(speaker.lines+" "+textOf(e.text.slice(prefix.length))).slice(-3072);
  }
  function receipt(p) {
    if (p.interrupted || p.refused) return false;
    if (p.kind==="talk") return p.answered && (c.now-p.lastLine>=3000 || c.now-p.sent>=8500);
    if (p.kind==="give") return (p.handed || p.answered) && items.length>0 && count(items,p.itemWcid)===0 &&
      !items.some(i=>i.guid===p.item);
    if (p.kind==="take") return items.some(i=>i.guid===p.guid && i.wcid===p.wcid);
    if (p.kind==="unlock") return h.TryGetObjectWcid(p.guid)===p.wcid &&
      !!(h.TryGetObjectDescFlags(p.guid)&0x1000) && h.TryGetObjectBoolProperty?.(p.guid,3)===false;
    if (p.kind==="open") return h.GetGroundContainerId()===p.guid && c.now-p.sent>=1200;
    if (p.kind==="retrieve") return items.some(i=>i.guid===p.item && i.wcid===p.itemWcid);
    if (p.kind==="read" && p.updated) {
      p.updated=false;
      const text=bookText(h,p);
      if (text) {
        p.pagesReceived=true;
        books.push(text);
        if (books.length>12) books.shift();
        return true;
      }
    }
    return false;
  }
  function settle(p,ok) {
    if (ok) {
      const row=nearby.get(p.guid);
      if (p.kind==="talk" && row && current(p) && idOf(row)===p.id) {
        const {name,lines}=speaker;
        const collection=/\b([1-6]) (?:different )?(?:pieces? of )?(armou?r|clothing|weapons?)\b/.exec(lines);
        const needed=collection && /\b(find|collect|gather|get)\b/.test(lines) ? Number(collection[1]) : 0;
        const itemType=needed && (collection[2]==="clothing"?4:collection[2].startsWith("arm")?2:1);
        if (contacts.size>=48) contacts.delete(contacts.keys().next().value);
        contacts.set(p.id,{...row,name,lines,at:c.now});
        p.collect=needed;
        if (needed) p.collectionType=itemType;
        const matches=items.filter(i=>requested(lines,textOf(i.name)));
        p.requests=matches.length;
        p.requested=!!matches.length || !unsafe.test(lines) && directive.test(lines);
        p.ambiguous=unsafe.test(lines);
        const {pending,novel}=model.talk(p,row,lines,items,matches);
        if (c.goal) c.goal.changed=novel;
        for (const key in enquiries) if (c.now-enquiries[key].at>=900000) delete enquiries[key];
        if (Object.keys(enquiries).length>=128) delete enquiries[Object.keys(enquiries)[0]];
        enquiries[p.id]={at:c.now,pending};
        if (matches.length===1) {
          const i=matches[0];
          p.itemType=i.itemType;
          p.expendable=eligible(h,i,contacts.get(p.id));
          p.zeroValue=i.value===0;
          p.bound=!!(i.attuned || i.bonded);
        }
      }
      if (p.kind==="take") model.acquired(p.wcid,p.request,"take");
      if (p.kind==="retrieve") model.acquired(p.itemWcid,null,"retrieve");
      if (p.kind==="open") chest={...p,until:c.now+10000};
      if (p.kind==="give" && enquiries[p.id]) enquiries[p.id].pending=false;
      if (p.kind==="give" || p.kind==="take") progress(m);
    }
    if (p.kind==="give") model.delivered(p,textOf(speaker?.item),contacts.get(p.id)?.lines || "",ok);
    if (p.kind==="retrieve") close();
    if (p.kind==="open" && !ok && !p.interrupted && h.GetGroundContainerId?.()===p.guid)
      h.CloseContainer?.(p.guid);
    speaker=undefined;
    c.finish(ok?"success":"unconfirmed");
    scan(items);
  }
  return {model,begin:()=>nearby.clear(),identify,scan,act,event,receipt,settle,wantsLoot,lootTask,wantsHunt,portalHint,leftInterior,
    currentLead:g=>accessContact()?.guid===g.guid,
    // An unresolved request still deserves the short post-kill wait
    // for a new drop, even without a lead to guide the next walk.
    awaitingDrop:()=>model.active().some(missing),
    seeking:wcid=>model.active().some(t=>actionable(t) && missing(t) && (wcid==null || model.leads(t,wcid))),
    reacquired:g=>[...nearby.values()].some(p=>p.action==="talk" && idOf(p)===g.contact),
    goals:add=>{for (const {g,weight} of choices) add(g,weight);},
    interested:accept=>choices.some(({g,weight})=>weight>=90 && (!accept || accept(g)) && distance(h.snap.pose,g)<24)};
}
