"""Local, deterministic checks. No load generation, real signals or live state writes."""
import asyncio
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))
import memory_guard as g
import relay
import workload_priority as wp


class LaunchTests(unittest.TestCase):
    def test_index_builds_share_the_heavy_slot_but_lookups_do_not(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(g, "PROC", Path(folder)):
            p = Path(folder) / str(os.getpid()+1)
            p.mkdir()
            for name in ("updatedb", "updatedb.plocat", "updatedb.plocate", "plocate-build", "cargo",
                         "plocate", "locate", "unrelated"):
                with self.subTest(name=name):
                    (p / "comm").write_text(name + "\n")
                    expected = name not in ("plocate", "locate", "unrelated")
                    self.assertEqual(g.competing_job(), expected)
            (p / "comm").unlink()
            self.assertFalse(g.competing_job())

    def test_only_protocol_changes_the_javascript_heap_preferences(self):
        original = dict(PLAYER_ID="test", PLAYER_MINUTES="360", PATH="/node/bin")
        for mode in ("protocol", "wire"):
            with patch.dict(os.environ, original, clear=True), patch.object(asyncio, "create_subprocess_exec") as run:
                asyncio.run(relay.start_player(mode))
                run.assert_awaited_once()
                args = list(run.call_args.args)
                self.assertEqual(args[:2], ["/node/bin/node", "--no-warnings"])
                script = args.index("rynth/cybernetic/campaign.mjs")
                self.assertEqual(args[2:script], ["--optimize-for-size", "--max-semi-space-size=2"]
                                 if mode == "protocol" else [])
                self.assertEqual(args[script+1:], ["resume", "test", "--profile", "/profile.json",
                    "--login", "/login.json", "--"+mode, "--minutes", "360", "--checkpoint-minutes", "5"])
                self.assertEqual(run.call_args.kwargs["env"], dict(original, MALLOC_ARENA_MAX="2")
                                 if mode == "protocol" else None)
                self.assertEqual(dict(os.environ), original)


class GuardTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.multiple(g, ROOT=root, CG=root/'dev', PROC=root/'proc',
                                         TRIP=root/'memory-trip.json'))
        self.enterContext(patch.object(g.shutil, 'disk_usage', return_value=Mock(free=25*1024**3)))
        for name, (cap, swap) in g.LIMITS.items():
            path=g.CG/name
            path.mkdir(parents=True)
            (path/'memory.max').write_text(str(cap*g.MIB))
            (path/'memory.swap.max').write_text(str(swap*g.MIB))
            (path/'memory.oom.group').write_text('1')
            (path/'memory.stat').write_text('anon 1048576\nkernel 2097152\nshmem 1048576\nfile 3999999999\n')
            (path/'memory.swap.current').write_text('0')
            (path/'memory.events').write_text('oom_kill 0\nmax 9999999\n')
            (path/'cgroup.procs').touch()
        (g.PROC/'self').mkdir(parents=True)
        (g.PROC/'self/cgroup').write_text('0::/unprotected')
        (g.PROC/'meminfo').write_text('MemAvailable: 4194304 kB\nSwapFree: 3145728 kB\n')

    def test_cap_and_membership(self):
        for group in (g.BUILD,g.LIGHT):
            self.assertTrue(g.capped(group))
            with self.assertRaises(SystemExit): g.check(group,inside=True)
            (g.PROC/'self/cgroup').write_text(f'0::/dev/{group}\n')
            g.check(group,inside=True)
            (g.PROC/'self/cgroup').write_text('0::/unprotected')
        (g.CG/g.BUILD/'memory.oom.group').write_text('0')
        self.assertFalse(g.capped(g.BUILD))
        self.assertFalse(g.optional_ok())

    def test_absent_or_unlimited(self):
        (g.CG/'memory.max').write_text('max')
        self.assertFalse(g.capped(g.BUILD))
        self.assertFalse(g.optional_ok())
        (g.CG/'memory.max').unlink()
        with self.assertRaises(SystemExit): g.check(g.BUILD)

    def test_exclusion(self):
        slots=g.CG/g.BUILD/'cgroup.procs'
        slots.write_text(str(os.getpid()))
        self.assertTrue(g.busy())
        self.assertFalse(g.busy(ignore_self=True))
        slots.write_text('8888')
        with self.assertRaises(SystemExit): g.check(g.BUILD)
        slots.write_text('')
        (g.PROC/'8888').mkdir()
        (g.PROC/'8888/comm').write_text('rustc')
        with self.assertRaises(SystemExit): g.check(g.BUILD)

    def test_review_yields_first(self):
        m=g.sample()
        self.assertTrue(g.optional_ok())
        self.assertEqual(m['builds']['used'],4)
        self.assertEqual(m['builds']['kills'],0)
        m['available']=2800
        self.assertIsNone(g.reason(m))
        self.assertTrue(g.reason(m,light=True))
        m['available']=2559
        self.assertTrue(g.reason(m))
        m['available']=1400
        self.assertTrue(g.severe(m))

    @patch.object(signal, 'signal')
    def test_running_campaign_has_room_for_a_brief_dip(self, _):
        for available in (2560, 2559, 2432, 2048, 2047, 1792, 1791, 1535, 500):
            with self.subTest(available=available):
                m = dict(g.sample(), available=available)
                self.assertEqual(bool(g.reason(m)), available < 2560)
                self.assertEqual(bool(g.reason(m, playing=True)), available < 1792)
                proc = Mock(returncode=0)
                proc.poll.side_effect = [None, 0]
                with patch.object(g, 'sample', return_value=m), patch.object(g, 'record_trip') as trip:
                    g.watch(proc, 0)
                self.assertEqual(trip.called, available < 1792)
                self.assertEqual(proc.terminate.called, available < 1792)
        m = dict(g.sample(), available=2200)
        for key, value in [('swapFree', 1023), ('diskFree', 15359)]:
            self.assertTrue(g.reason(dict(m, **{key:value}), playing=True))
        m[g.BUILD]['swap'] = 256
        self.assertTrue(g.reason(m, playing=True))

    def test_small_play_never_changes_admission_or_starts_a_reviewer(self):
        m = dict(g.sample(), available=1792, swapFree=2048)
        self.assertIsNone(g.reason(m, playing=True))
        self.assertTrue(g.reason(m))
        self.assertTrue(g.reason(m, light=True, packet=True))
        for group, limit in ((g.BUILD, 1536), (g.LIGHT, 128)):
            with patch.dict(m[group], used=limit):
                self.assertEqual(g.reserve(m, playing=True), 1792)
            for change in (dict(used=limit+1), dict(swap=1)):
                with patch.dict(m[group], change):
                    self.assertEqual(g.reserve(m, playing=True), 2048)
                    self.assertEqual(g.reason(m, playing=True), 'RAM reserve')
                    self.assertTrue(g.urgent_logout(m))
        with patch.dict(m, swapFree=2047):
            self.assertEqual(g.reserve(m, playing=True), 2048)
            self.assertTrue(g.urgent_logout(m))

    def test_reserve_can_stop_play_while_a_normal_logout_still_fits(self):
        for available in (2048, 1792, 1791, 1664, 1663, 1536, 1535, 500):
            m = dict(g.sample(), available=available)
            self.assertEqual(g.urgent_logout(m), available < 1664)
            self.assertEqual(g.severe(m), available < 1536)
            with patch.object(g, "cooling", return_value=800), patch.object(
                    g, "last_trip", return_value=(1, "RAM reserve")):
                self.assertEqual(g.urgent_logout(m), available < 1664)
            with patch.object(g, "cooling", return_value=800), patch.object(
                    g, "last_trip", return_value=(1, "build group pressure")):
                self.assertTrue(g.urgent_logout(m))
        m = dict(g.sample(), available=1760)
        for change in (dict(diskFree=15359), dict(swapFree=1000)):
            self.assertTrue(g.urgent_logout(dict(m, **change)))
        with patch.object(g, 'capped', return_value=False):
            self.assertTrue(g.urgent_logout(m))

    def test_compact_review_reserve_is_conditional(self):
        m = dict(g.sample(), available=2432)
        with patch.dict(os.environ, WB_COMPACT_REVIEW='1'), patch.object(g, 'sample', return_value=m):
            self.assertTrue(g.optional_ok(starting=True))
            self.assertTrue(g.optional_ok())
            with patch.object(g, 'cooling', return_value=1):
                self.assertFalse(g.optional_ok())
            with patch.dict(os.environ, WB_COMPACT_REVIEW='0'):
                self.assertFalse(g.optional_ok())
            for key, low in [('available', 2431), ('swapFree', 2047), ('diskFree', 15359)]:
                with patch.dict(m, {key:low}):
                    self.assertFalse(g.optional_ok())
            for group, limit in [(g.BUILD, 1536), (g.LIGHT, 128)]:
                with patch.dict(m[group], used=limit):
                    self.assertTrue(g.optional_ok())
                for key, size in [('used', limit + 1), ('swap', 1)]:
                    with patch.dict(m[group], {key:size}):
                        self.assertFalse(g.optional_ok())
        self.assertTrue(g.reason(m, light=True))
        self.assertTrue(g.reason(m, packet=True))

    def test_pressure(self):
        for key,val in [('diskFree',15000),('swapFree',1000)]:
            self.assertTrue(g.reason(dict(g.sample(), **{key:val})))
        m=g.sample()
        m[g.LIGHT]['used']=800
        self.assertTrue(g.reason(m,light=True,starting=True))
        self.assertIsNone(g.reason(m,light=True))
        m[g.BUILD]['swap']=256
        self.assertTrue(g.reason(m))
        m[g.BUILD].update(swap=0,used=2850)
        self.assertTrue(g.reason(m))
        (g.PROC/'meminfo').unlink()
        self.assertFalse(g.optional_ok())

    def test_repeated_trip(self):
        with patch.object(g.time,'time',return_value=50000):
            g.record_trip('RAM reserve')
            self.assertFalse(g.optional_ok())
            self.assertEqual(g.cooling(),900)
            self.assertFalse((g.ROOT/'paused').exists())
        with patch.object(g.time,'time',return_value=51000):
            self.assertEqual(g.cooling(),0)
            g.record_trip('RAM reserve')
            self.assertTrue((g.ROOT/'paused').exists())

    @patch.object(signal,'signal')
    def test_group_loss_survives_supervisor(self,_):
        (g.CG/g.BUILD/'memory.events').write_text('oom_kill 1\n')
        proc=Mock(returncode=0)
        proc.poll.return_value=0
        g.watch(proc,0)
        self.assertTrue(g.cooling())
        self.assertTrue((g.ROOT/'failed').exists())

    @patch.object(signal,'signal')
    def test_normal_pause(self,_):
        proc=Mock(returncode=0)
        proc.poll.return_value=0
        g.watch(proc,0)
        self.assertFalse(g.TRIP.exists())
        self.assertFalse((g.ROOT/'failed').exists())

    @patch.object(signal,'signal')
    def test_low_memory_requests_checkpoint(self,_):
        # A swapped campaign keeps the 2,048 MiB reserve even if it is small.
        (g.CG/g.BUILD/'memory.swap.current').write_text(str(g.MIB))
        (g.PROC/'meminfo').write_text('MemAvailable: 2000000 kB\nSwapFree: 3000000 kB\n')
        proc=Mock(returncode=0)
        proc.poll.side_effect=[None,0]
        g.watch(proc,0)
        proc.terminate.assert_called_once()
        self.assertEqual(g.last_trip()[1],'RAM reserve')

    @patch.object(signal,'signal')
    @patch.object(os,'killpg')
    def test_persistent_emergency_is_scoped(self,killpg,_):
        (g.PROC/'meminfo').write_text('MemAvailable: 900000 kB\nSwapFree: 3000000 kB\n')
        proc=Mock(returncode=-9,pid=321)
        proc.poll.return_value=None
        with patch.object(g.time,'monotonic',side_effect=[1,1,14]):
            g.watch(proc,0)
        killpg.assert_called_once_with(321,signal.SIGKILL)

    def test_priority_scope(self):
        tasks={'10':('codex','1','123'), '11':('bash','10','123'),
               '12':('node','11','123'), '13':('python3','1','123'),
               '14':('tailscaled','10','123')}
        self.assertEqual(wp.target('10',tasks,''),-900)
        self.assertEqual(wp.target('12',tasks,''),300)
        self.assertIsNone(wp.target('11',tasks,''))
        self.assertIsNone(wp.target('13',tasks,''))
        self.assertIsNone(wp.target('14',tasks,'0::/dev/builds'))
        self.assertEqual(wp.target('13',tasks,'0::/dev/wireagent'),500)

if __name__=='__main__':
    unittest.main()
