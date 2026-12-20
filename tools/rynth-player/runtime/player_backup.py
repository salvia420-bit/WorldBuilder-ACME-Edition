"""A resumable player backup is independent of the host and its databases."""
import hashlib, os, shutil, sqlite3, tarfile, tempfile, time
from contextlib import closing
from pathlib import Path
from player_runtime import R, CAMP

def digest(path):
    with path.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()

def save():
    disks=[Path('/mnt/wbterminal'+n) for n in ('1','2')]
    targets=[d/'wb-headless/saves' for d in disks if d.is_mount() and shutil.disk_usage(d).free>20*1024**3]
    if not targets: raise RuntimeError('No backup volume')
    for t in targets: t.mkdir(parents=True,exist_ok=True,mode=0o700)
    name='player-'+time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'.tar.gz'
    with tempfile.TemporaryDirectory(dir=targets[0]) as tmp:
        tmp=Path(tmp)
        with closing(sqlite3.connect(f'file:{CAMP}/campaign.sqlite?mode=ro',uri=True)) as src, closing(sqlite3.connect(tmp/'campaign.sqlite')) as dst:
            src.backup(dst)
            if dst.execute('pragma quick_check').fetchone()!=('ok',): raise RuntimeError('Journal check failed')
        with tarfile.open(tmp/name,'x:gz',compresslevel=2) as tar:
            for path in [tmp/'campaign.sqlite',CAMP/'events.jsonl',R/'player.json',R/'player-id',R/'player-login.json']:
                if path.is_file(): tar.add(path,arcname=path.name)
        sha=digest(tmp/name)
        for t in targets:
            dest=t/name
            with (tmp/name).open('rb') as src,dest.open('xb') as out:
                shutil.copyfileobj(src,out,1024*1024)
                out.flush()
                os.fsync(out.fileno())
            if digest(dest)!=sha: raise RuntimeError('Player backup mismatch')
            (t/(name+'.sha256')).write_text(sha+'  '+name+'\n')
            print('Verified',dest,flush=True)
