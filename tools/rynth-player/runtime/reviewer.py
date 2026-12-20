"""Generate a small numeric view and validate one advisory change offline."""
import hashlib, json, os, re, shutil, sqlite3, sys, time
from pathlib import Path
import memory_guard
from player_runtime import APP, R, PILOT, CAMP
WORK=R/'player-reviews'/PILOT
D=APP/'rynth/cybernetic'
POLICY=D/'player_ranking.js'
BOUNDS={'peer':(62,98),'smaller':(32,60),'newShop':(25,59),'revisit':(20,60),
        'frontier':(12,35),'repeatPenalty':(15,55),'distanceCost':(.1,.5)}
WIDTH=25*60*1000

def snapshot():
    safety={'reviewReady':memory_guard.optional_ok()}
    con=sqlite3.connect(f'file:{CAMP}/campaign.sqlite?mode=ro',uri=True,timeout=2)
    try:
        con.execute('pragma trusted_schema=off')
        con.execute('begin')
        latest=con.execute("select time,data->>'at',data->>'level' from events where type='sample' order by seq desc limit 1").fetchone()
        if not latest: return {**safety, 'playedSeconds':0,'windows':[]}
        end,elapsed,level=latest
        windows=[]
        for i in reversed(range(6)):
            lo,hi=elapsed-WIDTH*(i+1),elapsed-WIDTH*i
            if hi<=0: continue
            stats={'seconds':int((hi-max(lo,0))/1000)}
            # Bounds on seq avoid parsing the complete history each pass.
            begin=con.execute("select seq from events where type='sample' and data->>'at'<=? order by seq desc limit 1",(lo,)).fetchone()
            rows=con.execute("""select type, data->>'kind', data->>'gain', data->>'level',
                     data->>'creatureLevel', data->>'outcome',data->>'probe',
                     data->>'requested',data->>'errorCode'
                     from events where seq>? and data->>'at'>? and data->>'at'<=? and type in
                     ('confirmed','unconfirmed','xp','combat-yield','retreat','death','error','decision','outcome','field-lock')""",
                     (begin[0] if begin else 0,lo,hi))
            def inc(key,val=1): stats[key]=stats.get(key,0)+val
            for t,k,g,l,cl,o,probe,requested,code in rows:
                if t=='xp':
                    if type(g)==int and g>0: inc('xp',g)
                elif t=='combat-yield':
                    if type(l)==int and l>0 and type(cl)==int and cl>0:
                        inc('measured')
                        if 4*l<=5*cl<=6*l: inc('near')
                    else: inc('unknown')
                elif t=='field-lock':
                    if probe==1: inc('probes')
                elif t=='outcome':
                    if o in ('success','blocked','timeout','lost','unconfirmed'): inc(o)
                    if k=='portal' and type(code)==int and code>0:
                        inc('portal_refused')
                        if o in ('quest-required','quest-expired'): inc('portal_quest')
                elif t in ('confirmed','unconfirmed','decision'):
                    if t=='confirmed' and k=='talk' and requested==1: inc('requested_item')
                    if k in ('heal','equip','raise','shop','buy','sell','door','portal','scout','hunt','revisit','recall',
                             'talk','give','read','open','take','retrieve','unlock','contact'):
                        inc(t+'_'+k)
                else: inc(t)
            windows.append(stats)
        return {**safety, 'playedSeconds':int(elapsed/1000),'currentLevel':level if type(level)==int else None,
            'ageSeconds':max(0,int(time.time()-end/1000)), 'windows':windows}
    finally: con.close()

def prepare():
    WORK.mkdir(mode=0o700,parents=True,exist_ok=True)
    if WORK.is_symlink() or WORK.parent.is_symlink() or WORK.stat().st_mode & 0o077:
        raise ValueError('Use a private review directory')
    for name in ('player.js','player_policy.js','player_interactions.js','player_controller.js',
                 'player_ranking.js','snapshot.json','HANDOFF.md','base'):
        file=WORK/name
        if file.is_symlink() or (file.exists() and (not file.is_file() or file.stat().st_nlink!=1)):
            raise ValueError('Linked or unexpected review entry')
    for name in ('player.js','player_policy.js','player_interactions.js','player_controller.js','player_ranking.js'):
        shutil.copyfile(D/name, WORK/name)
    (WORK/'snapshot.json').write_text(json.dumps(snapshot(),indent=2))
    (WORK/'HANDOFF.md').touch(mode=0o600)
    (WORK/'base').write_text(hashlib.sha256(POLICY.read_bytes()).hexdigest())

def validate():
    before=POLICY.read_text()
    if hashlib.sha256(before.encode()).hexdigest()!=(WORK/'base').read_text().strip():
        raise ValueError('Baseline changed')
    path=WORK/POLICY.name
    if (path.is_symlink() or not path.is_file() or path.stat().st_nlink!=1
            or path.stat().st_size>2048): raise ValueError('Invalid proposal')
    after=path.read_text()
    if after==before: return None
    pattern=r'(?m)^  ([a-zA-Z]+): ([0-9]+(?:\.[0-9]+)?)(,?)$'
    def values(src):
        return {key:float(x) for key,x,_ in re.findall(pattern,src)}
    old,new=values(before),values(after)
    if (re.sub(pattern,r'  \1: #\3',after)!=re.sub(pattern,r'  \1: #\3',before) or
        set(old)!=set(new) or set(new)!=set(BOUNDS) or sum(new[k]!=old[k] for k in new)!=1 or
        any(not a<=new[k]<=b for k,(a,b) in BOUNDS.items())):
        raise ValueError('Only one bounded priority may change')
    return after

def test():
    """Check only the bounded proposal. Never run a JS suite in the light group."""
    if not memory_guard.member(memory_guard.LIGHT) or not memory_guard.optional_ok():
        raise RuntimeError('Review deferred by memory guard')
    proposal=validate()
    print('Valid advisory proposal.' if proposal else 'No proposed change.')


if __name__=='__main__':
    os.umask(0o077)
    if sys.argv[1:]==['test']:
        memory_guard.optional_entry()
    try:
        {'snapshot':lambda:print(json.dumps(snapshot(),indent=2)),'prepare':prepare,'test':test}[sys.argv[1]]()
    except Exception as e:
        print('Review operation refused',type(e).__name__)
        sys.exit(1)
