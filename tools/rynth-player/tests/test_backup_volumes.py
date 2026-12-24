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

    def test_prepare_requires_a_live_host_and_preserves_the_logout_link(self):
        _, supervisor = self.load_owners()
        for token, stopped, fault, expected in (
                (b'R', False, None, True), (b'C', False, None, False),
                (b'', False, None, False), (b'R', True, None, False),
                (b'R', False, 'pause requested', False), (b'R', False, 'RAM reserve', False)):
            with self.subTest(token=token, stopped=stopped, fault=fault):
                host, link = socket.socketpair()
                bot = SimpleNamespace(poll=lambda: 0 if stopped else None)
                with host, link, patch.object(supervisor, 'resources', return_value=fault) as check:
                    host.settimeout(1)
                    host.sendall(token)
                    host.shutdown(socket.SHUT_WR)
                    self.assertEqual(supervisor.host_ready(link.fileno(), bot), expected)
                    if not stopped:
                        check.assert_called_once_with(playing=True)
                    if expected:
                        supervisor.release_host(['--prepare-host-fd', str(link.detach())])
                        self.assertEqual(host.recv(1), b'C')
                        self.assertEqual(host.recv(1), b'')

    def test_campaign_boot_waits_for_the_host_and_releases_before_archive(self):
        import json
        import os
        for mode in ('compact', 'normal', 'publisher', 'reserve', 'stopped', 'pressure'):
            with self.subTest(mode=mode):
                owner, _ = self.load_owners()
                available = {'normal': 3400, 'reserve': 2500}.get(mode, 2730)
                (self.home/'player.json').write_text(json.dumps(dict(host='127.0.0.1', port=19000)))
                (self.home/'logs').mkdir(exist_ok=True)
                flag = self.home/'wire.enabled'
                flag.unlink(missing_ok=True)
                if mode == 'publisher':
                    flag.touch()
                events = []
                compact = mode in ('compact', 'stopped', 'pressure')
                guard = owner.guard
                guard.BUILD = 'test'
                guard.OPTIONAL_MIB = 3072
                guard.capped = guard.member = lambda group: True
                guard.workload_score = lambda score: None
                guard.sample = lambda: {'available': available}
                guard.reason = lambda m, *, playing=False: (mode == 'pressure' and playing) or m['available'] < 2560
                guard.backup_ok = lambda: False
                running = SimpleNamespace(poll=lambda: None, returncode=0)
                owner.database.start = lambda: events.append('database') or running
                owner.database.ready = lambda db: None
                owner.check_private = lambda: None
                owner.finish = lambda *a, **kw: None
                def start():
                    events.append('host')
                    with (self.home/'logs/ace.log').open('ab') as f:
                        f.write(b'Registering ModManager commands')
                    return running
                owner.start_server = start
                channels = []
                def spawn(argv, **kwargs):
                    self.assertEqual(argv[-2], '--prepare-host-fd' if compact else '--release-host-fd')
                    channel = socket.socket(fileno=os.dup(kwargs['pass_fds'][0]))
                    channel.settimeout(.3)
                    channels.append(channel)
                    self.addCleanup(channel.close)
                    events.append('prepare')
                    def wait(timeout):
                        self.assertEqual(channel.recv(1), b'')
                        events.append('archive')
                        return 0
                    return SimpleNamespace(poll=lambda: 0 if mode == 'stopped' else None, wait=wait)
                def logout(*args):
                    if compact:
                        self.assertEqual(channels[0].recv(1), b'R')
                    events.append('logout')
                owner.await_logout = logout
                with patch.dict('sys.modules', web=SimpleNamespace(roots=lambda: iter([self.home]))), \
                        patch.object(owner.sp, 'Popen', side_effect=spawn):
                    owner.main()
                if mode == 'reserve':
                    self.assertEqual(events, [])
                elif mode in ('pressure', 'stopped'):
                    self.assertEqual(events, ['database', 'host', 'prepare'])
                    self.assertEqual(channels[0].recv(1), b'')
                else:
                    self.assertEqual(events, ['database', 'host', 'prepare', 'logout', 'archive'])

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
