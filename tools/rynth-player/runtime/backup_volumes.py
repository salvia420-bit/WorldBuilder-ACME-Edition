"""Check each existing external volume independently before staging a save."""
import os
from pathlib import Path
import shutil
import stat
import tempfile

VOLUMES = (Path('/mnt/wbterminal1'), Path('/mnt/wbterminal2'))


def destinations(volumes=VOLUMES):
    ready = []
    for root in volumes:
        try:
            # A disconnected filesystem can still be a mount point and
            # report ample free space. Its first directory access can fail.
            if (root.is_symlink() or not root.is_mount() or
                    shutil.disk_usage(root).free <= 20 * 1024**3):
                continue
            device = root.stat().st_dev
            directory = root
            for part in ('wb-headless', 'saves'):
                directory = directory / part
                directory.mkdir(mode=0o700, exist_ok=True)
                meta = directory.lstat()
                if not stat.S_ISDIR(meta.st_mode) or meta.st_dev != device:
                    raise OSError('Unexpected backup directory')
            # Prove this user can still create a private temporary file.
            # A read-only remount may have occurred since the last save.
            with tempfile.TemporaryFile(dir=directory) as probe:
                if os.fstat(probe.fileno()).st_dev != device:
                    raise OSError('Backup device changed')
            ready.append(directory)
        except OSError as exc:
            print('Unavailable backup volume', root.name, 'errno', exc.errno, flush=True)
    if not ready:
        raise RuntimeError('No writable external backup volume')
    return ready
