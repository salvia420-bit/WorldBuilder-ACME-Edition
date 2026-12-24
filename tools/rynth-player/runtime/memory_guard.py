"""Dell cgroup admission, independent campaign watchdog and read-only diagnostics."""
import fcntl
import json
import os
from pathlib import Path
import resource
import shutil
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
CG = Path('/sys/fs/cgroup/dev')
PROC = Path('/proc')
MIB = 1024**2
BUILD = 'builds'
LIGHT = 'wireagent'
LIMITS = {'': (5120, 3072), BUILD: (3584, 2048), LIGHT: (4096, 2048)}
TRIP = ROOT / 'memory-trip.json'
COOLDOWN = 900
START_MIB = 2560
PLAY_MIB = 2048
SMALL_PLAY_MIB = 1792
LOGOUT_MIB = 1664
PACKET_MIB = 2432
OPTIONAL_MIB = 3072
ERRORS = (OSError, KeyError, ValueError, IndexError)


def fields(path):
    return {row[0].rstrip(':'): int(row[1]) for row in
            (line.split() for line in path.read_text().splitlines())}


def capped(group):
    try:
        for name in ('', group):
            path = CG / name
            for filename, limit in zip(('memory.max', 'memory.swap.max'), LIMITS[name]):
                if int((path / filename).read_text()) != limit * MIB:
                    return False
        return ((path / 'memory.oom.group').read_text().strip() == '1'
                and os.access(path / 'cgroup.procs', os.W_OK))
    except ERRORS:
        return False


def member(group):
    return f'0::/dev/{group}' in (PROC / 'self/cgroup').read_text().splitlines()


def workload_score(score):
    adj = PROC / 'self/oom_score_adj'
    if int(adj.read_text()) < score:
        adj.write_text(str(score))
    if int(adj.read_text()) < score:
        raise RuntimeError('Cannot reset inherited OOM protection')


def group_stats(name):
    path = CG / name
    stat = fields(path / 'memory.stat')
    # memory.current also includes reclaimable client asset cache.
    return dict(used=sum(stat[k] for k in ('anon', 'kernel', 'shmem')) // MIB,
                swap=int((path / 'memory.swap.current').read_text()) // MIB,
                kills=fields(path / 'memory.events')['oom_kill'])


def sample():
    mem = fields(PROC / 'meminfo')
    return dict(available=mem['MemAvailable'] // 1024, swapFree=mem['SwapFree'] // 1024,
                diskFree=shutil.disk_usage('/').free // MIB,
                builds=group_stats(BUILD), wireagent=group_stats(LIGHT))


def compact(m):
    b, w = m[BUILD], m[LIGHT]
    return b['used'] <= 1536 and w['used'] <= 128 and b['swap'] == w['swap'] == 0


def small_session(m):
    return compact(m) and m['swapFree'] >= 2048 and m['diskFree'] >= 15 * 1024


def reserve(m, *, light=False, playing=False, packet=False):
    # Starting a fresh browser or another heavy job needs extra room.
    # A running session can save normally at its own lower threshold.
    if not light:
        if not playing:
            return START_MIB
        return SMALL_PLAY_MIB if small_session(m) else PLAY_MIB
    # Only a small, explicitly selected diagnostic can use this margin.
    # If either group starts swapping or grows, reapply the full reserve.
    if packet and compact(m):
        return PACKET_MIB
    return OPTIONAL_MIB


def reason(m, light=False, starting=False, *, playing=False, packet=False):
    b, w = m[BUILD], m[LIGHT]
    if m['available'] < reserve(m, light=light, playing=playing, packet=packet):
        return 'RAM reserve'
    if m['swapFree'] < (2048 if light else 1024):
        return 'swap reserve'
    if m['diskFree'] < 15 * 1024:
        return 'SSD reserve'
    if b['used'] >= (2560 if light else 2850) or b['swap'] >= 256:
        return 'build group pressure'
    if b['used'] + w['used'] >= 4096:
        return 'combined group pressure'
    if light and (w['used'] >= (640 if starting else 896) or w['swap'] >= 128):
        return 'review group pressure'


def severe(m):
    return (m['available'] < 1536 or m['swapFree'] < 512 or
            m[BUILD]['used'] >= 3200 or m[BUILD]['swap'] >= 512)


def backup_ok():
    try:
        if not severe(sample()):
            return True
    except ERRORS:
        pass
    print('Emergency shutdown. Deferring archive copy until a clean stop.', flush=True)
    return False


def last_trip():
    try:
        data = json.loads(TRIP.read_text())
        return int(data['time']), str(data['reason'])
    except FileNotFoundError:
        return 0, None


def cooling():
    return max(0, last_trip()[0] + COOLDOWN - int(time.time()))


def urgent_logout(m):
    # A reserve stop already prevents further play and restarts. Give
    # an otherwise healthy client time to receive the roster reply.
    # The supervisor checks again every second, even during logout.
    if not capped(BUILD) or m['available'] < LOGOUT_MIB:
        return True
    fault = reason(m, playing=True)
    if cooling():
        if last_trip()[1] != 'RAM reserve':
            return True
        fault = fault or 'RAM reserve'
    return bool(fault and (fault != 'RAM reserve' or not small_session(m)))


def optional_ok(starting=False):
    try:
        return (capped(LIGHT) and capped(BUILD) and not cooling()
                and not reason(sample(), light=True, starting=starting,
                               packet=os.environ.get('WB_COMPACT_REVIEW') == '1'))
    except ERRORS + (TypeError,):
        return False


def optional_entry():
    """Re-exec a lightweight Python launcher once via the verified system wrapper."""
    if not member(LIGHT):
        os.execv(sys.executable, [sys.executable, '-B', str(ROOT / 'memory_guard.py'),
                 'optional', sys.executable, '-B', *sys.argv])
    if not optional_ok():
        raise SystemExit('Optional work deferred by laptop memory guard')
    workload_score(500)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def busy(ignore_self=False):
    return any(not ignore_self or int(pid) != os.getpid()
               for pid in (CG / BUILD / 'cgroup.procs').read_text().split())


def competing_job():
    # Catch heavy work started by a tool that skipped the shared launcher.
    for path in PROC.iterdir():
        if not path.name.isdigit() or path.name == str(os.getpid()):
            continue
        try:
            name = (path / 'comm').read_text().strip()
            # The system file indexer can occupy the same reserve as a
            # browser. Linux truncates updatedb.plocate in /proc/PID/comm.
            if name in ('updatedb', 'updatedb.plocat', 'updatedb.plocate', 'plocate-build'):
                return True
            if name in ('cargo', 'rustc', 'wasm-pack', 'wasm-opt', 'chrome-headless', 'headless_shell'):
                return True
            if name not in ('node', 'nodejs', 'dotnet', 'chrome', 'chromium'):
                continue
            with (path / 'cmdline').open('rb') as f:
                args = f.read(4096).split(b'\0')[1:]
            if name == 'dotnet' and args and args[0] in (b'build', b'publish', b'test', b'msbuild'):
                return True
            if name in ('node', 'nodejs') and any(a.endswith(b'run-js-headless.mjs') for a in args[:4]):
                return True
            if name in ('chrome', 'chromium') and any(a.startswith(b'--headless') for a in args):
                return True
        except (OSError, ValueError):
            continue
    return False


def check(group, inside=False):
    if not capped(group) or (inside and not member(group)):
        raise SystemExit('Work refused. Missing or incorrect memory cgroup.')
    if group == LIGHT:
        if not optional_ok(starting=True):
            raise SystemExit('Optional work deferred by laptop memory guard')
    else:
        if busy(ignore_self=inside) or competing_job():
            raise SystemExit('Heavy slot occupied. Check wb-memory before starting another job.')
        problem = reason(sample())
        if problem:
            raise SystemExit('Work deferred by laptop memory guard. ' + problem)


def wrapper(group, cmd):
    program = 'capped-build' if group == BUILD else 'capped-wireagent'
    return ['/usr/local/bin/' + program, sys.executable, '-B', str(ROOT / 'memory_guard.py'),
            'enter', group, *cmd]


def enter(group, cmd):
    check(group, inside=True)
    workload_score(300 if group == BUILD else 500)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.execvp(cmd[0], cmd)


def record_trip(why):
    now = int(time.time())
    previous, _ = last_trip()
    repeat = bool(previous and now - previous < 7200)
    tmp = TRIP.with_suffix('.tmp')
    tmp.write_text(json.dumps(dict(time=now, reason=why)) + '\n')
    tmp.replace(TRIP)
    if (ROOT / 'wire.enabled').exists():
        (ROOT / 'wire.defer').touch()
    if repeat:
        (ROOT / 'paused').touch()
    print(time.strftime('%F %T'), 'Memory stop', why,
          'manual resume required' if repeat else '15 minute cooldown', flush=True)


def watch(proc, initial_kills):
    """Runs outside builds so a cgroup OOM cannot take the restart brake with it."""
    stopping = deadline = emergency = None
    def forward(*_):
        proc.terminate()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, forward)
    while proc.poll() is None:
        try:
            m = sample()
            problem = reason(m, playing=True) if capped(BUILD) else 'build cap changed'
            urgent = severe(m)
        except ERRORS:
            problem, urgent = 'memory readings unavailable', False
        if problem and not stopping:
            stopping = problem
            proc.terminate()  # lab or player forwards a checkpoint request
            record_trip(problem)
            deadline = time.monotonic() + 180
        if stopping:
            now = time.monotonic()
            emergency = (emergency or now + 12) if urgent else None
            if (now >= deadline or (emergency and now >= emergency)) and proc.poll() is None:
                # Only the still-owned child session. Never kill the shared cgroup.
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
                break
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
    try:
        killed = group_stats(BUILD)['kills'] > initial_kills
    except ERRORS:
        killed = True
    if not stopping and (killed or proc.returncode in (-9, 137)):
        stopping = 'cgroup OOM or forced stop'
        record_trip(stopping)
    if stopping or proc.returncode:
        (ROOT / 'failed').touch()
    return proc.returncode


def launch(action, cmd):
    if action == 'optional':
        check(LIGHT)
        args = wrapper(LIGHT, cmd)
        os.execv(args[0], args)
    # Hold the lock across the join. Cgroup occupancy also catches orphaned children.
    with (ROOT / 'heavy.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit('Another heavy job is starting')
        if action == 'bot' and (cooling() or (ROOT / 'paused').exists()):
            return 0
        check(BUILD)
        args = wrapper(BUILD, cmd)
        if action == 'build':
            os.set_inheritable(lock.fileno(), True)
            os.execv(args[0], args)
        before = group_stats(BUILD)['kills']
        proc = subprocess.Popen(args, start_new_session=True, pass_fds=(9,))
        return watch(proc, before)


def status():
    import workload_priority
    result = dict(priorities=workload_priority.scan(), buildCap=capped(BUILD), reviewCap=capped(LIGHT), reviewReady=optional_ok())
    try:
        result.update(sample(), heavyBusy=busy() or competing_job(), cooldownSeconds=cooling(),
                      lastStop=last_trip()[1], paused=(ROOT / 'paused').exists())
        result['reservesMiB'] = dict(start=START_MIB, playing=reserve(result, playing=True),
                                     normalPlay=PLAY_MIB, logout=LOGOUT_MIB, optional=OPTIONAL_MIB,
                                     packet=reserve(result, light=True, packet=True))
    except ERRORS + (TypeError,):
        result['unavailable'] = True
    for name in ('tailscaled', 'watchdog', 'earlyoom'):
        pids = subprocess.run(['/usr/bin/pgrep', '-x', name], stdout=subprocess.PIPE, text=True).stdout.split()
        scores = []
        for pid in pids:
            try:
                scores.append(int((PROC / pid / 'oom_score_adj').read_text()))
            except ERRORS:
                pass
        result[name] = dict(running=bool(pids), oomAdj=scores)
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    action, *args = sys.argv[1:] or ['status']
    if action == 'status':
        status()
    elif action == 'enter' and len(args) >= 2 and args[0] in (BUILD, LIGHT):
        enter(args[0], args[1:])
    elif action in ('bot', 'build', 'optional') and args:
        raise SystemExit(launch(action, args))
    else:
        raise SystemExit('Usage: wb-memory [status] or capped-build COMMAND [ARG ...]')
