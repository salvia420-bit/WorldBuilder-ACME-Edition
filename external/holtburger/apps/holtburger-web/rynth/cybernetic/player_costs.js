// Estimate a future death in played milliseconds. This book never
// writes into the six observed time totals. The first linked win is
// measured separately by the earnings clock.
const HOUR=3600000;
const valid=n=>Number.isSafeInteger(n) && n>0;
const update=(a,b)=>a==null ? b : .75*a+.25*b;
const amount=i=>i.stackSize ?? 1;
const same=(a,b)=>a && b && a.n===b.n && a.free===b.free &&
  Object.keys(a.units).length===Object.keys(b.units).length &&
  Object.keys(a.units).every(k=>a.units[k]===b.units[k]);

// An inventory outage, split, equip change or missing identification
// alone cannot prove a shortage. Compare quantities across the entire
// pack, using only personally worn equipment and identified treatments
// as candidates. No instance identifier survives this observation.
function snapshot(items,known,free,at) {
  if (!Array.isArray(items) || items.length<4 || items.length>320 ||
      !(Number.isSafeInteger(free) && free>=0)) return;
  const units={}, watch={}, seen=new Set();
  for (const i of items) {
    if (!valid(i?.wcid) || !valid(i.guid) || !valid(amount(i)) || seen.has(i.guid)) return;
    seen.add(i.guid);
    units[i.wcid]=(units[i.wcid] || 0)+amount(i);
    const row=known.get(i.guid);
    if (i.equipMask>0) watch[i.wcid]="gear";
    else if (row?.wcid===i.wcid && row.guid===i.guid && !row.protectedItem &&
        ["kit","health","stamina"].includes(row.role)) watch[i.wcid]="supplies";
  }
  return {n:items.length,free,units,watch,at};
}

export function shortages(before,after,prices,now) {
  if (!before || !after || after.n<4 || after.n<.6*before.n || after.n>=before.n ||
      after.free<before.free || !(now>=after.at && after.at>before.at)) return;
  const out={gear:0,supplies:0,priced:0,ms:0};
  const missing={};
  for (const key in after.units) if (!(before.units[key]>=after.units[key])) return;
  for (const key in before.watch) {
    const n=before.units[key]-(after.units[key] || 0);
    if (!(n>0)) continue;
    const kind=before.watch[key], price=prices[key];
    if (kind==="supplies" && after.free===before.free) continue;
    out[kind]+=n;
    if (!(price?.ms>0 && price.at<=before.at && now-price.at<12*HOUR)) continue;
    out.priced+=n;
    out.ms+=price.ms*n;
    missing[key]={n,ms:price.ms};
  }
  out.ms=Math.round(out.ms);
  return {out,missing};
}

// Credit actual earnings against the time spent below the previous
// condition. Attribute only the shortfall, and only on paired samples
// after the first payment. This is an observed opportunity cost, not
// proof that the penalty caused every change in production.
export function shortfall(ms,xp,rate) {
  return ms>0 && xp>=0 && rate>0 && Number.isFinite(rate) ?
    Math.round(Math.max(0,ms-xp*HOUR/rate)) : 0;
}
export function projectedLoss(m) {
  const e=m.economy, book=e?.losses;
  const d=book?.open;
  const first=e?.lossMs ?? m.metrics?.lastDeathToXpMs ?? 0;
  const outstanding=d && d.first==null ? Math.max(0,m.elapsed-d.at) : 0;
  const debt=d ? shortfall(d.reduced,d.earned,d.reference)+
    Math.max(0,(d.inventory?.ms || 0)-(d.covered || 0)) : 0;
  return Math.round(Math.max(first,outstanding,book?.lower || 0)+Math.max(book?.extra || 0,debt));
}

export function lossStudy(c) {
  const m=c.memory, db=m.economy;
  const book=db.losses ??= {prices:{},observed:0};
  let before, stable, checking, after, next=0, resume;
  const penalty=()=>Number.isInteger(m.vitae) && m.vitae>=0 && m.vitae<100 ? m.vitae : undefined;
  const clear=()=>{before=stable=checking=after=undefined;};
  function interrupt(kind) {
    if (["buy","sell","give","study","merge","heal","cast","repack"].includes(kind)) clear();
  }
  function inventory(items,known,free,continuous) {
    // Death itself suspends the clock. The first healthy sheet
    // resumes it, without serving as an inventory comparison.
    if (!continuous && checking && !checking.resumed) {
      checking.resumed=true;
      return;
    }
    if (!continuous || m.pending && !["raise","train","recall","equip","unwear"].includes(m.pending.kind)) return clear();
    if (c.now<next) return;
    next=c.now+2000;
    const frame=snapshot(items,known,free,c.now);
    if (!frame) return clear();
    if (checking) {
      const d=book.open;
      if (!d || c.now-d.at>45000 || m.metrics.loot!==checking.loot) return clear();
      if (m.recoveringSince!=null || c.now-d.at<6000) return;
      if (!same(frame,after)) {after=frame;return;}
      if (c.now-after.at<4000) return;
      const result=shortages(checking,frame,book.prices,c.now);
      clear();
      if (result) {
        d.inventory=result.out;
        d.missing=result.missing;
        if (result.out.gear || result.out.supplies) c.emit("replacement-observed",result.out);
      }
    }
    stable=same(frame,before) && c.now-before.at<=4000 ? frame : undefined;
    before=frame;
  }
  // Only a matched transfer can teach the effort per unit. An item
  // price, category, name or offer cannot manufacture a time estimate.
  function acquired(id,n,ms) {
    if (!valid(id) || !valid(n) || !valid(ms) || ms>12000) return;
    const rows=book.prices;
    if (!rows[id] && Object.keys(rows).length>=64) {
      let oldest;
      for (const k in rows) if (!oldest || rows[k].at<rows[oldest].at) oldest=k;
      delete rows[oldest];
    }
    const price=rows[id] ??= {n:0};
    price.n++;
    price.ms=update(price.ms,ms/n);
    price.at=c.now;
    const d=book.open, missing=d?.missing?.[id];
    if (!missing) return;
    const count=Math.min(missing.n,n);
    missing.n-=count;
    // A confirmed replacement during the measured loss or recovery
    // phase has already occupied time. Do not append it again.
    d.covered=(d.covered || 0)+count*missing.ms;
    if (!missing.n) delete d.missing[id];
  }
  function finish(reason) {
    const d=book.open;
    if (!d) return;
    delete book.open;
    clear();
    const complete=d.first!=null;
    const recovery=Math.max(0,(d.ready ?? d.first ?? c.now)-d.at);
    const returnMs=complete ? Math.max(0,d.first-d.at-recovery) : 0;
    const replacement=Math.max(0,Math.round((d.inventory?.ms || 0)-(d.covered || 0)));
    const lost=shortfall(d.reduced,d.earned,d.reference);
    if (complete) {
      book.observed++;
      book.extra=update(book.extra,lost+replacement);
      book.lower=0;
    } else {
      book.censored=(book.censored || 0)+1;
      book.lower=Math.max(book.lower || 0,c.now-d.at);
    }
    book.last={reason,complete,recovery,returnMs,penalized:d.penalized,reduced:d.reduced,
      earned:d.earned,reference:Math.round(d.reference),lost,replacement,
      ...(d.inventory && {inventory:d.inventory}),projected:projectedLoss(m)};
    c.emit("death-cost",book.last);
  }
  function died() {
    const evidence=stable;
    finish("another death");
    const s=db.ledger;
    const reference=s.paid>=4 && s.ms>=120000 ? s.linked*HOUR/s.ms : 0;
    book.open={at:c.now,prior:penalty(),reference,penalized:0,reduced:0,earned:0};
    if (evidence && c.now>=evidence.at && c.now-evidence.at<=3000 && !m.pending)
      checking={...evidence,loot:m.metrics.loot};
    stable=before=after=resume=undefined;
    next=0;
  }
  function tick({ms,continuous,health,stamina,linked}) {
    const d=book.open;
    if (!d) return;
    const now=c.now,p=penalty();
    if (now<d.at || now-d.at>=6*HOUR) return finish("limit");
    if (!continuous) {resume=undefined;delete d.clearAt;return;}
    if (d.ready==null && m.recoveringSince==null && health>=.9 && stamina>=.65) d.ready=now;
    const weak=p!=null && d.prior!=null && p>d.prior;
    if (weak) {
      d.saw=true;
      delete d.clearAt;
      if (resume && ms>0 && ms<=2500) {
        d.penalized+=ms;
        if (d.first!=null) {d.reduced+=ms;d.earned+=linked;}
      }
    } else if (p!=null && d.prior!=null && p<=d.prior) d.clearAt ??= now;
    else delete d.clearAt;
    resume=weak;
    if (linked>0 && d.first==null) {
      d.first=now;
      d.ready ??= now;
    }
    if (d.first!=null && now-d.at>=45000 &&
        (d.saw && d.clearAt!=null && now-d.clearAt>=8000 || !d.saw && now-d.first>=60000))
      finish(d.saw?"recovered":"unmeasured");
  }
  return {inventory,interrupt,acquired,died,tick};
}
