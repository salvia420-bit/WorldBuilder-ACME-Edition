"""The public surface accepts fixed labels and UTC times. No arbitrary text."""
from contextlib import closing
from functools import lru_cache
from pathlib import Path
import hashlib, json, re, sqlite3, time
from PIL import Image, ImageDraw, ImageFont

ROOT=Path(__file__).resolve().parent.parent
PI=ROOT/'player-reviews'/(ROOT/'player-id').read_text().strip()
PILOT=hashlib.sha256(b'pilot/'+(ROOT/'player-id').read_bytes().strip()).hexdigest()
DECISION=dict(continue_='Keep playing',observe='Keep observing',test='Test one change',pause='Pause play',resume='Resume play')
DECISION['continue']=DECISION.pop('continue_')
REASON=dict(stable='Play is stable and reserves are healthy.',sample='More comparable encounters are needed.',
    travel='Repeated travel is costing hunting time.',encounters='The recent fights are outside the target range.',
    supplies='The pilot needs to check its supplies.',safety='A safety check needs attention.',
    coverage='The recent evidence is incomplete.',recovery='The pilot is recovering after a setback.')
NEXT=dict(travel='Travel and detours',fights='Near-level fights',safety='Health and stamina',
    supplies='Healing supplies',forecasts='Forecast accuracy',coverage='Missing observations')
PRIORITY=dict(stay='Stay and hunt',relocate='Move hunting area',resupply='Restock supplies',
    withdraw='Pull back',repair='Fix the route')
LIMIT=dict(supply='Supplies',sustain='Health or stamina',access='Access to the hunt',
    distribution='Creature levels',capability='Skills or equipment',none='None identified')
TEST=dict(peer_cluster='Find a group near level',persist='Revisit a proven spot',escape='Keep a larger reserve',
    kit='Restock earlier',path='Check the approach',collect='Gather more evidence')
PREP=dict(protect='Protect reserves',rest='Recover stamina',buff='Refresh buffs',
    train='Train item magic',link='Check a return portal',ready='Ready to hunt')
TARGETS=(('Near-level win','peer',dict(success='Likely',miss='Unlikely')),
         ('Health risk','risk',dict(loss='Elevated',safe='Low')),
         ('XP or entry','progress',dict(gain='Likely',dry='Unlikely')))
def stamp(t):
    return time.strftime('%H:%M:%S',time.gmtime(t))+' UTC'

def read_pi():
    active=False
    try:
        state=json.loads((ROOT/'pi-overseer-state.json').read_bytes()[:4096])
        active=state.get('active') is True and 0<=time.time()-state['lastRun']<1500
    except Exception: pass
    try:
        with (PI/'HANDOFF.md').open('r') as f:
            section=f.read(4096).split('## Decision and clock',1)[1].split('## ',1)[0]
        action,why,check=re.search(r'^STREAM ([a-z]+) ([a-z]+) ([a-z]+)$',section,re.M).groups()
        t=int(re.search(r'\b(1[0-9]{9})\b',section)[1])
        if 0<=time.time()-t<86400:
            return active,(t,DECISION[action],REASON[why],NEXT[check])
    except Exception: pass
    return active,None

def read_jev():
    ledger=ROOT/'players/jev-usage.sqlite'
    try:
        if not ledger.is_file() or ledger.is_symlink(): return ()
        with closing(sqlite3.connect(ledger.as_uri()+'?mode=ro',uri=True,timeout=.5)) as db:
            db.execute('PRAGMA query_only=ON')
            db.execute('PRAGMA trusted_schema=OFF')
            entries=[]
            for t,raw in db.execute("""SELECT s.receipt,p.result FROM study s JOIN spend p ON p.digest=s.digest
                WHERE s.pilot=? AND s.source='live' AND p.result IS NOT NULL
                  AND s.receipt BETWEEN ? AND ? ORDER BY s.receipt DESC LIMIT 4""",
                (PILOT,int((time.time()-86400)*1000),int(time.time()*1000))):
                c=json.loads(raw)['choices']
                entries.append((t/1000,PRIORITY[c['priority']],LIMIT[c['bottleneck']],PREP[c['preparation']],
                                TEST[c['test']],tuple(phrases[c[k]] for _,k,phrases in TARGETS)))
            return tuple(entries)
    except Exception: return ()

BG='#07161e'
EDGE='#254149'
WHITE='#f6f8f4'
MUTED='#a4bdc0'
ICE='#62e6c4'
GOLD='#f5c36e'
BLUE='#76baff'
@lru_cache(maxsize=40)
def font(size,kind):
    return ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans'+kind+'.ttf',size)

def board(active,pi,jev,standby):
    img=Image.new('RGB',(1280,720),BG)
    d=ImageDraw.Draw(img)
    def text(x,y,s,size=17,color=WHITE,kind='-Bold',limit=280,right=False):
        while size>11 and d.textlength(s,font=font(size,kind))>limit: size-=1
        d.text((x,y),s,fill=color,font=font(size,kind),anchor='rm' if right else 'lm')
    def rule(y): d.line((983,y,1257,y),fill=EDGE,width=1)
    d.rectangle((960,0,1279,719),fill='#0c202a')
    d.line((960,0,960,720),fill=EDGE)
    d.rectangle((960,0,1279,4),fill=GOLD)
    text(983,38,'JEV',27,GOLD)
    text(1256,38,'ADVISOR',14,MUTED,right=True)
    rule(67)
    if jev:
        t,action,limit,prep,test,forecast=jev[0]
        text(983,95,'LATEST CALL',13,GOLD)
        text(1256,95,stamp(t),14,MUTED,'Mono',right=True)
        text(983,138,action,27,WHITE,limit=275)
        for i,(label,val) in enumerate([('CONSTRAINT',limit),('PREPARATION',prep),('NEXT TEST',test)]):
            y=186+61*i
            text(983,y,label,13,MUTED)
            text(983,y+24,val,19,WHITE,limit=275)
        rule(360)
        text(983,387,'3 MIN FORECAST',14,GOLD)
        for i,(label,_,_) in enumerate(TARGETS):
            y=422+i*33
            text(983,y,label,16,WHITE,'')
            text(1256,y,forecast[i],16,ICE if forecast[i] in ('Likely','Low') else GOLD,right=True)
        rule(515)
        text(983,545,'PREVIOUS CALLS',14,GOLD)
        for i,(t,action,*_) in enumerate(jev[1:]):
            y=581+i*35
            text(983,y,stamp(t)[:5],15,MUTED,'Mono')
            text(1256,y,action,16,WHITE,limit=199,right=True)
        text(983,695,'Advisory only   /   All times UTC',13,MUTED,'')
    else:
        text(983,130,'Awaiting a review',23)
    d.rectangle((0,540,959,719),fill='#0a1d28')
    d.rectangle((0,540,959,543),fill=BLUE)
    text(23,576,'PI REVIEW',22,BLUE)
    text(183,576,'FIELD REVIEW',14,MUTED)
    if active: text(406,576,'Review in progress',16,ICE)
    if pi:
        t,action,why,check=pi
        text(934,576,'LAST REVIEW   '+stamp(t),15,MUTED,'Mono',right=True)
        text(23,627,action,33,WHITE,limit=580)
        text(24,680,why,20,WHITE,'',limit=590)
        d.line((632,604,632,695),fill=EDGE,width=2)
        text(660,627,'NEXT CHECK',14,BLUE)
        text(660,669,check,21,ICE,limit=273)
    else:
        text(23,645,'Awaiting the next field review',26,WHITE,limit=800)
    if standby:
        text(70,225,'DERETH   /   FIELD LOG',20,ICE)
        text(70,283,'Reconnecting to the game',39,WHITE,limit=820)
        text(70,341,'Gameplay will return when the camera is ready.',22,MUTED,'',limit=820)
    return img
