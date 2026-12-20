"""Synthetic player checkpoints. No resources or server processes."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "rynth/cybernetic"))
from player_check import verify, SOAK, WINDOW


class PlayerCheck(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.profile = 'f'*64
        root = Path(temp.name)/('player-'+self.profile[:32])
        root.mkdir()
        self.journal = root/'campaign.sqlite'
        self.db = sqlite3.connect(self.journal)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE campaign(config,memory,paused);
            CREATE TABLE events(seq INTEGER PRIMARY KEY,type,data);
            CREATE TABLE checkpoints(seq INTEGER PRIMARY KEY,memory);
        """)
        self.cfg = dict(profile=self.profile, variant='player')
        memory = dict(elapsed=SOAK,metrics=dict(xp=80,kills=2,discoveries=3))
        self.db.execute("INSERT INTO campaign VALUES(?,?,0)",(json.dumps(self.cfg),json.dumps(memory)))
        self.db.execute("INSERT INTO checkpoints(memory) VALUES(?)",(json.dumps(memory),))
        self.launch()
        self.log('sample',at=1000)

    def launch(self):
        self.log('run',config=self.cfg,sources=[dict(sha256=self.profile)])

    def log(self,kind,**row):
        self.db.execute("INSERT INTO events(type,data) VALUES(?,?)",(kind,json.dumps(row)))

    def check(self):
        self.db.commit()
        return verify(self.journal)

    def test_only_completed_windows_and_restart_with_continuity(self):
        self.log('combat-yield',at=WINDOW,level=10,creatureLevel=11)
        self.log('combat-yield',at=WINDOW+1,level=10)
        self.log('sample',at=2*WINDOW)
        self.assertFalse(self.check()['passed'])
        self.launch()
        self.log('sample',at=2*WINDOW)
        self.assertFalse(self.check()['checks']['restart'])
        self.log('sample',at=SOAK)
        result=self.check()
        self.assertTrue(result['passed'])
        self.assertEqual(len(result['windows']),6)
        a,b=result['windows'][:2]
        self.assertEqual((a['measured'],a['near'],b['unknown'],b['near']),(1,1,1,0))
        self.assertFalse((self.journal.parent.parent/'world.sqlite').exists())

    def test_wrong_profile_clock_regression_or_stale_checkpoint_fails(self):
        self.log('run',config=self.cfg,sources=[dict(sha256='a'*64)])
        self.log('sample',at=0)
        self.log('sample',at=SOAK)
        self.db.execute('DELETE FROM checkpoints')
        result=self.check()
        for key in ('profile','clock','checkpoint'):
            self.assertFalse(result['checks'][key])
        self.assertFalse(result['passed'])

    def test_reports_only_latest_logout(self):
        self.assertIsNone(self.check()['lastLogout'])
        self.log('logout',reason='clear',outcome='confirmed')
        self.log('logout',reason='emergency',outcome='timeout')
        self.assertEqual(self.check()['lastLogout'],dict(reason='emergency',outcome='timeout'))

    def test_short_run_counts_no_future_windows(self):
        self.db.execute("UPDATE campaign SET memory=?",(json.dumps(dict(elapsed=5000)),))
        report=self.check()
        self.assertEqual(report['windows'],[])
        self.assertFalse(report['checks']['sixHours'])
        self.assertFalse(report['checks']['sixWindows'])
