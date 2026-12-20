"""Read-only acceptance checks on one player journal. All windows use played time."""
from contextlib import closing
from pathlib import Path
import json
import sqlite3
import sys

WINDOW = 25*60*1000
SOAK = 6*60*60*1000


def verify(path):
    with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True, timeout=3)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        cfg, raw, pause = db.execute("SELECT config,memory,paused FROM campaign").fetchone()
        config, m = json.loads(cfg), json.loads(raw) or {}
        elapsed = m.get("elapsed",0)
        metrics = m.get("metrics",{})
        identity = config.get("profile")
        if config.get("variant") != "player" or not identity or path.parent.name != "player-"+identity[:32]:
            raise ValueError("Expected a single player journal")
        windows = [dict(xp=0,kills=0,measured=0,unknown=0,near=0,deaths=0) for _ in range(6)]
        checks = dict(profile=True,clock=True,checkpoint=False,restart=False)
        runs = errors = disconnects = 0
        last = 0
        confirmed = {}
        pending_restart = None
        last_logout = None
        for kind,at,body in db.execute("""SELECT type,data->>'at',CASE WHEN type!='sample' THEN data END
                FROM events WHERE type IN ('run','session','sample','end','death','combat-yield','xp',
                'error','disconnect','confirmed','logout') ORDER BY seq"""):
            e = json.loads(body) if body else {}
            if kind=="run":
                if e.get("sources") != [{"sha256":identity}] or e.get("config",{}).get("profile")!=identity:
                    checks["profile"]=False
                if runs and last>0:
                    pending_restart=last
                runs+=1
            if kind=="sample" and type(at)==int:
                if at<last: checks["clock"]=False
                if pending_restart is not None and at>pending_restart:
                    checks["restart"]=True
                    pending_restart=None
                last=at
            if kind=="error": errors+=1
            if kind=="disconnect": disconnects+=1
            if kind=="logout": last_logout=dict(outcome=e.get("outcome"),reason=e.get("reason"))
            if kind=="confirmed" and e.get("kind") in ("raise","buy","sell","heal","equip","recall","shop","door","portal","talk","give","take","open","read","retrieve","unlock"):
                k=e["kind"]
                confirmed[k]=confirmed.get(k,0)+1
            if type(at)!=int or at<=0 or at>6*WINDOW: continue
            w=windows[(at-1)//WINDOW]
            if kind=="xp": w["xp"]+=e.get("gain",0)
            if kind=="death": w["deaths"]+=1
            if kind=="combat-yield":
                w["kills"]+=1
                level,foe=e.get("level"),e.get("creatureLevel")
                if type(foe)==int and foe>0 and type(level)==int and level>0:
                    w["measured"]+=1
                    w["near"]+=int(4*level<=5*foe<=6*level)
                else: w["unknown"]+=1
        saved=db.execute("SELECT memory->>'elapsed' FROM checkpoints ORDER BY seq DESC LIMIT 1").fetchone()
        checks["checkpoint"]=bool(saved and 0<=elapsed-saved[0]<=310000)
        checks.update(sixWindows=elapsed>=6*WINDOW, sixHours=elapsed>=SOAK,
                      clean=not pause and errors==0, exploration=metrics.get("discoveries",0)>1,
                      combat=metrics.get("kills",0)>0, progression=metrics.get("xp",0)>0)
        return dict(playedSeconds=elapsed//1000, launches=runs, checks=checks,
                    passed=all(checks.values()), disconnects=disconnects, errors=errors,
                    lastLogout=last_logout, confirmed=confirmed, windows=windows[:elapsed//WINDOW],
                    current=dict(xp=metrics.get("xp",0),kills=metrics.get("kills",0),
                                 deaths=metrics.get("deaths",0),places=metrics.get("discoveries",0)))


if __name__ == "__main__":
    print(json.dumps(verify(Path(sys.argv[1])),indent=2))
