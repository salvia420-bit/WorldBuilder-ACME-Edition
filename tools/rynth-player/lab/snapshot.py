"""Take a consistent backup after game shutdown with private MariaDB still running."""
import hashlib, os, shutil, sqlite3, subprocess as sp, tarfile, tempfile, time
from pathlib import Path
from database import R, SOCK, DATA, query, APP

def digest(f):
    with f.open('rb') as src:
        return hashlib.file_digest(src,'sha256').hexdigest()

def snapshot():
    if Path(query('select @@datadir')).resolve()!=DATA: raise RuntimeError('Wrong database')
    mounts=[Path(f'/mnt/wbterminal{i}') for i in (1,2)]
    targets=[m for m in mounts if m.is_mount() and shutil.disk_usage(m).free>20*1024**3]
    if not targets: raise RuntimeError('No backup volume')
    # Stream the archive onto external storage. Never stage a growing journal on /.
    name=time.strftime('lab-%Y%m%dT%H%M%SZ',time.gmtime())+'.tar.gz'
    with tempfile.TemporaryDirectory(dir=targets[0]/'wb-headless') as tmp:
        d=Path(tmp)
        with (d/'game.sql').open('xb') as out:
            sp.run(['mariadb-dump','--no-defaults','--protocol=socket',f'--socket={SOCK}','--single-transaction','--quick','--databases','ace_auth','ace_shard'],stdout=out,check=True)
        with tarfile.open(d/name,'x:gz',compresslevel=2) as tar:
            tar.add(d/'game.sql',arcname='game.sql')
            for f in ['lab.py','snapshot.py','database.py','build-ace','db.cnf']:
                if (R/f).is_file(): tar.add(R/f,arcname='local/'+f)
            tar.add(R/'ace/Source/ACE.Server/Config.js',arcname='local/Config.js')
            tar.add(APP/'docs/rynth-ace-recycle/single-return.patch',arcname='local/single-return.patch')
        sha=digest(d/name)
        for mount in targets:
            out=mount/'wb-headless/saves'
            out.mkdir(mode=0o700,parents=True,exist_ok=True)
            dest=out/name
            with (d/name).open('rb') as src, dest.open('xb') as dst:
                shutil.copyfileobj(src,dst,1024*1024)
                dst.flush()
                os.fsync(dst.fileno())
            if digest(dest)!=sha: raise RuntimeError('Backup failed verification')
            with (out/(name+'.sha256')).open('x') as check: check.write(sha+'  '+name+'\n')
            print('Verified',dest,flush=True)
