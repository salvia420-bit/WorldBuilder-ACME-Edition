"""Optional laboratory owner. No player login, journal or decision API."""
import json, os, signal, socket, subprocess as sp, sys, time
from pathlib import Path
import database
import memory_guard as guard
from database import R
from snapshot import snapshot
RUN=R/'ace/Source/ACE.Server/bin/x64/Release/net10.0'
PAUSE=R/'paused'
STOP=False
def stop(*_):
    global STOP
    STOP=True
def log(*args): print(*args, flush=True)
def start_server():
    # Only the single-player server should change its collection policy.
    # Let .NET return unused segments between bursts of exploration.
    env=dict(os.environ, DOTNET_gcServer='0', DOTNET_GCRetainVM='0', DOTNET_GCConserveMemory='9',
             MALLOC_ARENA_MAX='2')
    with (R/'logs/ace.log').open('ab') as out:
        p=sp.Popen(['dotnet','ACE.Server.dll'],cwd=RUN,stdin=sp.PIPE,stdout=out,stderr=sp.STDOUT,env=env)
    (R/'logs/ace.pid').write_text(str(p.pid)+'\n')
    return p

def finish(p,command=None,wait=60):
    if not p or p.poll() is not None: return
    try:
        if command:
            p.stdin.write(command)
            p.stdin.flush()
        else: p.terminate()
        p.wait(timeout=wait)
    except (BrokenPipeError,sp.TimeoutExpired):
        if p.poll() is None:
            log('Timed out stopping',p.pid)
            p.terminate()
            try: p.wait(timeout=15)
            except sp.TimeoutExpired: p.kill(); p.wait()

def await_logout(link,client,db,ace):
    """Free the server before large archives compete for the same memory."""
    link.settimeout(1)
    deadline=None
    while client.poll() is None:
        if deadline is None and (STOP or db.poll()!=None or ace.poll()!=None):
            client.terminate()
            deadline=time.monotonic()+150
        if deadline is not None and time.monotonic()>=deadline:
            raise sp.TimeoutExpired('supervisor',150)
        try:
            signal_byte=link.recv(1)
        except socket.timeout:
            continue
        except OSError:
            break
        if signal_byte==b'C':
            # The supervisor closed the player and all its companions.
            # Closing our socket after shutdown releases the archive copy.
            finish(ace,b'shutdown\n',90)
        break

def check_private():
    cfg=json.loads((RUN/'Config.js').read_text())
    assert cfg['Server']['Accounts']['DefaultAccessLevel']==0
    assert cfg['Server']['Network']['Host']=='127.0.0.1' and cfg['Server']['Network']['Port']==19000
    assert all(c['Host']=='127.0.0.1' and c['Port']==13306 for c in cfg['MySql'].values())
    if database.query('select count(*) from ace_auth.account where accessLevel=5')!='1':
        raise RuntimeError('ACE administrator guard failed')
    if database.query("select count(*) from ace_auth.account where accountName!='reserved-local-admin' and accessLevel!=0")!='0':
        PAUSE.touch()
        raise RuntimeError('Unexpected ACE account permissions')


def main():
    if not guard.member(guard.BUILD) or not guard.capped(guard.BUILD):
        raise RuntimeError('Missing memory cap')
    guard.workload_score(300)
    if STOP or PAUSE.exists() or guard.reason(guard.sample()): return
    cfg=json.loads((R/'player.json').read_text())
    if (cfg['host'],cfg['port'])!=('127.0.0.1',19000): raise RuntimeError('Disable lab host for another target')
    # A removed disk may still appear in the mount table. Check the
    # selected client release before opening the host or its database.
    from web import roots
    if not any(roots()):
        log('Waiting for matching client assets')
        return
    db=ace=client=owner=None
    try:
        db=database.start()
        database.ready(db)
        if STOP or PAUSE.exists() or guard.reason(guard.sample()): return
        check_private()
        logfile=R/'logs/ace.log'
        offset=logfile.stat().st_size if logfile.exists() else 0
        # The lab and its client are one admitted campaign. Under pressure
        # prepare an empty browser while the server loads, with the full
        # launch reserve still required by both. Login waits for readiness.
        sample=guard.sample()
        if STOP or PAUSE.exists() or guard.reason(sample): return
        early=sample['available']<guard.OPTIONAL_MIB and not (R/'wire.enabled').exists()
        ace=start_server()
        owner,child_link=socket.socketpair()
        def supervise(option):
            with child_link:
                fd=child_link.fileno()
                return sp.Popen([sys.executable,'-u',R/'supervise.py',option,str(fd)],pass_fds=(fd,))
        if early:
            client=supervise('--prepare-host-fd')
        with logfile.open('rb') as startup:
            startup.seek(offset)
            for _ in range(180):
                if ace.poll()!=None: raise RuntimeError('ACE startup failed')
                if b'Registering ModManager commands' in startup.read(256*1024): break
                if STOP or PAUSE.exists() or early and client.poll()!=None: return
                time.sleep(1)
            else: raise RuntimeError('ACE startup timeout')
        if STOP or PAUSE.exists() or guard.reason(guard.sample(),playing=early): return
        if early:
            if client.poll()!=None: return
            try: owner.sendall(b'R')
            except OSError: return
        else:
            client=supervise('--release-host-fd')
        # Send EOF before waiting for the supervisor to finish its archive.
        with owner:
            await_logout(owner,client,db,ace)
        if client.wait(timeout=150): raise RuntimeError('Player closed with error')
    finally:
        if owner is not None:
            owner.close()
            child_link.close()
        finish(client,wait=120)
        finish(ace,b'shutdown\n',90)
        try:
            if client and db.poll()==None and ace.returncode==0 and guard.backup_ok():
                check_private()
                snapshot()
        finally: finish(db,wait=100)
if __name__=='__main__':
    os.umask(0o077)
    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    try: main()
    except Exception:
        (R/'failed').touch()
        raise
