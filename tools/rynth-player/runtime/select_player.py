"""Bind a supplied account and matching client assets to an isolated player journal."""
import argparse, fcntl, hashlib, json, os, shutil, sqlite3, subprocess, tempfile
from pathlib import Path

os.umask(0o077)
r=Path(__file__).resolve().parent
app=Path.home()/'projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('profile',type=Path)
parser.add_argument('login',type=Path)
parser.add_argument('--lab',action='store_true',help='Start the separately provisioned private host')
args=parser.parse_args()
if not (r/'paused').is_file(): raise SystemExit('Pause play before changing the active profile')
with (r/'lock').open('a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    cfg=json.loads(args.profile.read_text())
    if cfg.get('bridge')!='ws://127.0.0.1:18080/': raise SystemExit('Use the private client bridge')
    if args.lab and (cfg.get('host'),cfg.get('port'))!=('127.0.0.1',19000):
        raise SystemExit('The local host is restricted to its own endpoint')
    if cfg.get('assets'):
        assets=Path(cfg['assets']).resolve(strict=True)
        if not Path(cfg['assets']).is_absolute() or not (assets/'manifest.json').is_file():
            raise SystemExit('Use the absolute client resource directory')
        with (assets/'manifest.json').open('rb') as src:
            if hashlib.file_digest(src,'sha256').hexdigest()!=cfg['manifest']:
                raise SystemExit('Asset identity mismatch')
    env=dict(PATH=str(r/'node/bin')+':/usr/bin',HOME=str(Path.home()),DERETH_HOME=str(r/'players'))
    def campaign(command,*argv):
        run=subprocess.run(['node','--no-warnings','rynth/cybernetic/campaign.mjs',command,*argv,
            '--profile',args.profile.absolute(),'--login',args.login.absolute()],cwd=app,env=env,
            capture_output=True,text=True,timeout=15)
        if run.returncode: raise SystemExit('Invalid profile, existing character or login permissions')
        return run.stdout.strip()
    pilot=campaign('identify')
    journal=r/'players'/pilot/'campaign.sqlite'
    if not journal.is_file(): campaign('init',pilot)
    with sqlite3.connect(journal.as_uri()+'?mode=ro',uri=True) as db:
        cfg=json.loads(db.execute('SELECT config FROM campaign').fetchone()[0])
        if cfg.get('variant')!='player' or cfg.get('id')!=pilot: raise SystemExit('Wrong journal')
    previous=(r/'player-id').read_text().strip() if (r/'player-id').exists() else ''
    if previous:
        folder=r/'profiles'/previous
        folder.mkdir(parents=True,exist_ok=True,mode=0o700)
        for name in ('player.json','player-login.json'):
            shutil.copyfile(r/name,folder/name)
    with tempfile.TemporaryDirectory(dir=r) as tmp:
        folder=Path(tmp)
        shutil.copyfile(args.profile,folder/'player.json')
        shutil.copyfile(args.login,folder/'player-login.json')
        (folder/'player-id').write_text(pilot+'\n')
        if args.lab: (r/'host-lab').touch()
        else: (r/'host-lab').unlink(missing_ok=True)
        for name in ('player.json','player-login.json','player-id'):
            (folder/name).replace(r/name)
    print('Profile selected. Play remains paused.')
