"""Fake mounts exercise loss of either mirror without using real drives."""
from contextlib import redirect_stdout
import errno
import importlib.util
import io
import socket
import threading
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

    def load_owners(self):
        deps = {'memory_guard': SimpleNamespace(), 'database': SimpleNamespace(R=self.home),
                'snapshot': SimpleNamespace(snapshot=None), 'web': SimpleNamespace(roots=None),
                'player_runtime': SimpleNamespace(APP=self.home / 'a/b', R=self.home,
                                                  CAMP=self.home / 'player', sandbox=None),
                'player_backup': SimpleNamespace(save=None)}
        with patch.dict('sys.modules', deps), patch('os.umask'):
            return module('owner', 'lab/lab.py'), module('supervisor', 'runtime/supervise.py')

    def test_only_the_game_host_receives_the_collection_settings(self):
        owner, _ = self.load_owners()
        (self.home/'logs').mkdir()
        before = {'DOTNET_GCRetainVM':'1', 'DOTNET_PROCESSOR_COUNT':'2', 'LANG':'C.UTF-8'}
        with patch.dict(owner.os.environ, before, clear=True), patch.object(owner.sp, 'Popen') as launch:
            launch.return_value = SimpleNamespace(pid=17)
            self.assertIs(owner.start_server(), launch.return_value)
            self.assertEqual(dict(owner.os.environ), before)
            self.assertEqual(launch.call_args.args, (['dotnet','ACE.Server.dll'],))
            options = launch.call_args.kwargs
            self.assertEqual(options['cwd'], owner.RUN)
            self.assertEqual(options['stdin'], owner.sp.PIPE)
            self.assertEqual(options['env'], dict(before, DOTNET_gcServer='0', DOTNET_GCRetainVM='0', DOTNET_GCConserveMemory='9',
                                                    MALLOC_ARENA_MAX='2'))
            self.assertEqual((self.home/'logs/ace.pid').read_text(), '17\n')

    def test_logout_escalates_if_reserve_deteriorates_while_waiting(self):
        _, supervisor = self.load_owners()
        directory = supervisor.CAMP
        directory.mkdir()
        samples = iter((1760, 1620))
        supervisor.guard = SimpleNamespace(sample=lambda: next(samples), urgent_logout=lambda m: m < 1664,
                                            severe=lambda m: m < 1536, ERRORS=(OSError,))
        seen = []
        def wait(timeout):
            self.assertLessEqual(timeout, 1)
            seen.append(((directory/'stop').exists(), (directory/'stop-urgent').exists()))
        supervisor.stop_player(SimpleNamespace(poll=lambda: 0 if len(seen)==2 else None, wait=wait))
        self.assertEqual(seen, [(True,False), (True,True)])

    def test_release_only_after_logout_and_before_the_player_archive(self):
        owner, supervisor = self.load_owners()
        for urgent in (True, False):
            owner.STOP = urgent
            log = []
            running = SimpleNamespace(poll=lambda: None)
            client = SimpleNamespace(poll=lambda: None, terminate=lambda: log.append('stop'))
            def finish(process, command, wait):
                self.assertIs(process, running)
                self.assertEqual((command, wait), (b'shutdown\n', 90))
                log.append('shutdown')
            def close_player(fd):
                log.append('logout')
                supervisor.release_host(['--release-host-fd', str(fd)])
                log.append('save')
            outer, inner = socket.socketpair()
            with outer, inner, patch.object(owner, 'finish', finish):
                worker = threading.Thread(target=close_player, args=(inner.detach(),), daemon=True)
                worker.start()
                owner.await_logout(outer, client, running, running)
                self.assertNotIn('save', log)
            worker.join(timeout=2)
            self.assertFalse(worker.is_alive())
            self.assertEqual([x for x in log if x != 'stop'], ['logout', 'shutdown', 'save'])
            self.assertEqual(log.count('stop'), int(urgent))

    def test_unavailable_channel_keeps_the_ordinary_backup_path(self):
        owner, supervisor = self.load_owners()
        supervisor.release_host([])
        self.assertEqual(self.log.getvalue(), '')
        outer, inner = socket.socketpair()
        outer.close()
        supervisor.release_host(['--release-host-fd', str(inner.detach())])
        self.assertIn('acknowledgement unavailable', self.log.getvalue())
        running = SimpleNamespace(poll=lambda: None)
        for value in (b'', b'?'):
            outer, inner = socket.socketpair()
            with outer, patch.object(owner, 'finish') as finish:
                with inner:
                    inner.sendall(value)
                owner.await_logout(outer, running, running, running)
                finish.assert_not_called()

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
