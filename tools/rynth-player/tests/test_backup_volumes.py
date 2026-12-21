"""Fake mounts exercise loss of either mirror without using real drives."""
from contextlib import redirect_stdout
import errno
import importlib.util
import io
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[1]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, TOOLS / path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


storage = module('backup_volumes', 'runtime/backup_volumes.py')


class Volumes(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.a, self.b = self.home / 'left', self.home / 'right'
        self.a.mkdir()
        self.b.mkdir()
        self.roots = [self.a, self.b]
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        self.space = self.enterContext(patch.object(storage.shutil, 'disk_usage',
                                                    return_value=SimpleNamespace(free=21 * 1024**3)))
        self.log = self.enterContext(redirect_stdout(io.StringIO()))

    def test_both_volumes_are_usable_and_private(self):
        paths = storage.destinations(self.roots)
        self.assertEqual(paths, [p / 'wb-headless/saves' for p in self.roots])
        for p in paths:
            self.assertEqual(p.stat().st_mode & 0o777, 0o700)
            self.assertEqual(list(p.iterdir()), [])

    def test_shutdown_after_a_successful_space_check(self):
        real = Path.mkdir
        def mkdir(path, *args, **kwargs):
            if path.parent == self.a:
                raise OSError(errno.EIO, 'shutdown')
            return real(path, *args, **kwargs)
        with patch.object(Path, 'mkdir', mkdir):
            self.assertEqual(storage.destinations(self.roots), [self.b / 'wb-headless/saves'])
        self.assertIn('left errno 5', self.log.getvalue())

    def test_an_unreadable_second_volume_cannot_block_the_first(self):
        self.space.side_effect = [SimpleNamespace(free=21 * 1024**3), OSError(errno.EIO, 'shutdown')]
        self.assertEqual(storage.destinations(self.roots), [self.a / 'wb-headless/saves'])

    def test_no_ssd_fallback_for_disconnected_or_full_volumes(self):
        with patch.object(Path, 'is_mount', return_value=False):
            self.assertRaises(RuntimeError, storage.destinations, self.roots)
        self.space.return_value = SimpleNamespace(free=20 * 1024**3)
        self.assertRaises(RuntimeError, storage.destinations, self.roots)
        for d in self.roots:
            self.assertFalse(list(d.iterdir()))

    def test_skip_read_only_filesystems_and_symlinks(self):
        target = self.home / 'elsewhere'
        target.mkdir()
        (self.a / 'wb-headless').symlink_to(target)
        with patch.object(storage.tempfile, 'TemporaryFile', side_effect=OSError(errno.EROFS, 'ro')):
            self.assertRaises(RuntimeError, storage.destinations, self.roots)
        self.assertFalse(list(target.iterdir()))
        self.assertEqual(storage.destinations(self.roots), [self.b / 'wb-headless/saves'])

    def test_no_host_or_database_without_exact_client_release(self):
        (self.home / 'player.json').write_text('{"host":"127.0.0.1","port":19000}')
        guard = SimpleNamespace(BUILD='builds', member=lambda group: True, capped=lambda group: True,
                                workload_score=lambda score: None, sample=lambda: {}, reason=lambda row: None)
        db = SimpleNamespace(R=self.home, start=lambda: self.fail('opened database'))
        deps = {'memory_guard': guard, 'database': db, 'snapshot': SimpleNamespace(snapshot=None),
                'web': SimpleNamespace(roots=lambda: iter(()))}
        with patch.dict('sys.modules', deps):
            owner = module('offline_lab', 'lab/lab.py')
            owner.main()
        self.assertIn('Waiting for matching client assets', self.log.getvalue())
