"""One low-priority, supervised Rynth campaign on the laptop."""
import json, os, shutil, signal, socket, sqlite3, subprocess as sp, sys, time, traceback
from pathlib import Path
import tempfile
from player_runtime import APP, R, CAMP, sandbox
from player_backup import save
import memory_guard as guard
from web import roots

os.umask(0o077)
HB=APP.parents[1]
CG=Path('/sys/fs/cgroup/dev/builds')
PAUSE=R/'paused'
WIRE_DEFER=300
STOP=False
def stop(*_):
    global STOP
    STOP=True

def log(*args): print(time.strftime('%Y-%m-%d %H:%M:%S'),*args,flush=True)
def resources(*, playing=False):
    if STOP or PAUSE.exists(): return 'pause requested'
    if shutil.disk_usage('/').free < 18*1024**3: return 'SSD reserve'
    if not guard.capped(guard.BUILD): return 'memory cap unavailable'
    problem=guard.reason(guard.sample(), playing=playing)
    if problem: return problem
    if not list(roots()): return 'waiting for an archive drive'
    # Yield to a new capped build or another laptop task.
    for pid in (CG/'cgroup.procs').read_text().split():
        try:
            label=Path(f'/proc/{pid}/comm').read_text().strip()
            if label in ('cargo','rustc','wasm-pack','dotnet','node','python3','npm','bash') and os.getsid(int(pid))!=os.getsid(0):
                return 'other capped job'
        except (OSError,ValueError): pass

def child(args,name,cwd=R,console=False):
    with (R/'logs'/f'{name}.log').open('ab') as out:
        p=sp.Popen(args,cwd=cwd,stdin=sp.PIPE if console else sp.DEVNULL,stdout=out,stderr=sp.STDOUT)
    (R/'logs'/f'{name}.pid').write_text(str(p.pid)+'\n')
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

def stop_player(bot):
    # A clean character logout needs time for the server's roster reply.
    # Recheck pressure even during an operator pause or scheduled shutdown.
    deadline=time.monotonic()+55
    while bot.poll() is None:
        try:
            m=guard.sample()
            urgent=guard.urgent_logout(m)
            severe=guard.severe(m)
        except guard.ERRORS:
            urgent=severe=True
        if urgent and not (CAMP/'stop-urgent').exists(): (CAMP/'stop-urgent').touch()
        if severe: deadline=min(deadline,time.monotonic()+6)
        if not (CAMP/'stop').exists(): (CAMP/'stop').touch()
        remaining=deadline-time.monotonic()
        if remaining<=0:
            finish(bot,wait=10)
            break
        try: bot.wait(timeout=min(1,remaining))
        except sp.TimeoutExpired: pass


def paused():
    if not CAMP.exists(): return False
    db=sqlite3.connect(f'file:{CAMP}/campaign.sqlite?mode=ro',uri=True)
    try: return bool(db.execute('select paused from campaign').fetchone()[0])
    finally: db.close()

def host_ready(fd,bot):
    """Read a single local readiness byte without consuming the logout link."""
    with socket.socket(fileno=os.dup(fd)) as host_link:
        host_link.settimeout(.5)
        until=time.monotonic()+190
        while bot.poll() is None and time.monotonic()<until:
            if resources(playing=True): return False
            try: return host_link.recv(1)==b'R'
            except socket.timeout: continue
    return False

def release_host(args):
    """Only the optional lab inherits a one-byte shutdown channel."""
    if len(args)!=2 or args[0] not in ('--release-host-fd','--prepare-host-fd'):
        return
    try:
        with socket.socket(fileno=int(args[1])) as link:
            link.settimeout(110)
            link.sendall(b'C')
            link.recv(1)  # EOF after the local game server has closed.
    except (OSError,ValueError):
        # The original backup path still works without a lab handshake.
        log('Local host shutdown acknowledgement unavailable')

def main():
    if not guard.member(guard.BUILD) or not guard.capped(guard.BUILD): raise RuntimeError('Missing memory cap')
    guard.workload_score(300)
    if paused():
        PAUSE.touch()
        log('Campaign requested a stop, inspect before resuming.')
        return
    reason=resources()
    if reason: log(reason); return
    staged=len(sys.argv)==3 and sys.argv[1]=='--prepare-host-fd'
    web=bridge=bot=relay=None
    cfg=json.loads((R/'player.json').read_text())
    if cfg['bridge']!='ws://127.0.0.1:18080/': raise RuntimeError('Bridge port mismatch')
    host=cfg['host']
    port=cfg['port']
    import ipaddress
    ipaddress.IPv4Address(host)
    if type(port)!=int or not 1<=port<65535: raise RuntimeError('Invalid target')
    folder=tempfile.TemporaryDirectory(dir=R,prefix='io-')
    try:
        bridge=child([HB/'target/release/holtburger-wsbridge','--listen','127.0.0.1:18080','--allow-target',f'{host}:{port}:{port+1}','--max-conns','2'],'bridge')
        web=child([sys.executable,R/'web.py'],'web')
        time.sleep(.25 if staged else 2)
        companions=[bridge,web]
        if any(p.poll()!=None for p in companions): raise RuntimeError('Port occupied or local service failed')
        reason=resources()
        if reason: log(reason); return
        defer=R/'wire.defer'
        wire_requested=(R/'wire.enabled').exists()
        remaining=max(0,WIRE_DEFER-(time.time()-defer.stat().st_mtime)) if defer.exists() else 0
        if wire_requested:
            remaining=max(remaining,guard.last_trip()[0]+guard.COOLDOWN+WIRE_DEFER-time.time())
        wire=wire_requested and remaining<=0
        minutes=360 if wire or not wire_requested else max(1,min(15,(remaining+59)//60))
        if (R/'restart-test').exists(): minutes=2
        (CAMP/'stop-urgent').unlink(missing_ok=True)
        (CAMP/'stop').unlink(missing_ok=True)
        relay=child([sys.executable,R/'relay.py','outside',folder.name,'wire' if wire else 'protocol'],'relay')
        companions.append(relay)
        for _ in range(50):
            if (Path(folder.name)/'18765').is_socket(): break
            time.sleep(.1)
        else: raise RuntimeError("Player relay failed")
        if staged:
            if wire: raise RuntimeError('Cannot prepare a publisher')
            (Path(folder.name)/'prepare').touch(exist_ok=False)
        reason=resources()
        if reason: log(reason); return
        log('Starting isolated player',minutes,'minutes')
        bot=child(sandbox(folder.name,wire,minutes),'campaign')
        if staged:
            # Only the lab owner can signal readiness. Never send host
            # output, world data or credentials over the control channel.
            if not host_ready(int(sys.argv[2]),bot): return
            (Path(folder.name)/'ready').touch(exist_ok=False)
        while bot.poll()==None:
            if any(p.poll()!=None for p in companions): raise RuntimeError('Local service stopped')
            reason=resources(playing=True)
            if reason: log(reason); break
            time.sleep(1)
        if bot.returncode:
            if wire: defer.touch()
            raise RuntimeError('Campaign error, see private campaign log')
    finally:
        if bot and bot.poll() is None:
            stop_player(bot)
        finish(relay)
        finish(web)
        finish(bridge)
        folder.cleanup()
        if bot and bot.returncode==0:
            release_host(sys.argv[1:])
        if bot and bot.returncode==0 and guard.backup_ok():
            save()
            report=R/'players'/(CAMP.name+'.verification.json')
            with report.with_suffix('.tmp').open('w') as out:
                sp.run([sys.executable,'-B',APP/'rynth/cybernetic/player_check.py',CAMP/'campaign.sqlite'],
                       stdout=out,check=True,timeout=120)
            report.with_suffix('.tmp').replace(report)
            (R/'restart-test').unlink(missing_ok=True)
        log('Player closed')
if __name__=='__main__':
    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    pid=R/'supervisor.pid'
    pid.write_text(str(os.getpid())+'\n')
    try:
        main()
        (R/'failed').unlink(missing_ok=True)
    except Exception:
        (R/'failed').touch()
        traceback.print_exc()
        sys.exit(1)
    finally: pid.unlink(missing_ok=True)
