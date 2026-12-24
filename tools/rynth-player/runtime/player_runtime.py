"""Run the player with exactly one writable journal and an isolated loopback."""
import os, re
from pathlib import Path
R=Path(__file__).resolve().parent
APP=Path.home()/'projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web'
PILOT=(R/'player-id').read_text().strip()
if not re.fullmatch('player-[0-9a-f]{32}',PILOT):
    raise ValueError("Invalid journal identity")
CAMP=R/'players'/PILOT
if CAMP.is_symlink() or not (CAMP/'campaign.sqlite').is_file():
    raise ValueError("Initialize this player first")

def sandbox(folder,wire,minutes):
    args=['bwrap','--die-with-parent','--unshare-net','--unshare-pid','--unshare-ipc','--unshare-uts',
          '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--tmpfs','/dev/shm',
          '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
          '--symlink','usr/bin','/bin','--ro-bind','/etc/fonts','/etc/fonts',
          '--ro-bind','/etc/ld.so.cache','/etc/ld.so.cache','--ro-bind','/etc/passwd','/etc/passwd',
          '--ro-bind','/etc/hosts','/etc/hosts','--ro-bind','/etc/nsswitch.conf','/etc/nsswitch.conf',
          '--ro-bind',R/'node','/node','--ro-bind',R/'relay.py','/relay.py',
          '--ro-bind',R/'player.json','/profile.json','--ro-bind',R/'player-login.json','/login.json',
          '--ro-bind',Path.home()/'.cache/ms-playwright','/browsers',
          '--bind',CAMP,'/journals/'+PILOT,'--bind',folder,'/relay','--clearenv']
    for name in ['node_modules','rynth','plugins','app','scene3d','live-api','package.json','ui/ac_spell_target_type.js','ui/ac_spell_target_compat.js','ui/ac_spell_formula.js']:
        if (APP/name).exists(): args+=['--ro-bind',APP/name,'/app/'+name]
    env=dict(HOME='/tmp/home',LANG='C.UTF-8',PATH='/node/bin:/usr/bin',PYTHONDONTWRITEBYTECODE='1',
             DERETH_HOME='/journals',PLAYWRIGHT_BROWSERS_PATH='/browsers',
             PLAYER_SUPERVISOR=str(os.getpid()),PLAYER_MINUTES=str(minutes),PLAYER_ID=PILOT,
             RYNTH_URL='http://127.0.0.1:18765/apps/holtburger-web/index.html')
    if wire: env.update(CHROME_PATH='/usr/lib/chromium/chromium',EGL_PLATFORM='surfaceless')
    for k,v in env.items(): args+=['--setenv',k,v]
    return args+['--chdir','/app','--','/usr/bin/python3','/relay.py','inside','/relay','wire' if wire else 'protocol']
