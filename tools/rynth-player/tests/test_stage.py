"""Exercise the public installation in an empty home. Never starts a game or a model."""
from contextlib import closing
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
REPO = HERE.parents[1]


class Stage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.home = self.root / "home"
        self.state = self.home / ".local/state/wb-headless"
        self.bin = self.home / ".local/bin"
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", PYTHONDONTWRITEBYTECODE="1")

    def call(self, *args, expect=0):
        result = subprocess.run(args, cwd=self.root, capture_output=True, stdin=subprocess.DEVNULL,
                                env=self.env, timeout=20)
        self.assertEqual(result.returncode, expect)
        return result.stdout + result.stderr

    def stage(self, *args, expect=0):
        return self.call(sys.executable, "-B", HERE / "stage.py", *args, expect=expect)

    def test_plan_and_player_only(self):
        self.assertIn(b"Plan only", self.stage())
        self.assertFalse(self.home.exists())
        self.stage("--stage", self.home)
        self.assertTrue((self.state / "paused").is_file())
        self.assertEqual((self.bin / "wb-bot").resolve(), self.state / "wb-bot")
        self.assertFalse((self.state / "pi-agent").exists())
        self.assertFalse((self.bin / "wb-bot-jev").exists())
        self.assertFalse((self.state / "host-lab").exists())
        self.assertFalse((self.state / "wire.enabled").exists())
        self.assertFalse((self.state / "player-id").exists())
        self.assertFalse((self.state / "players/jev-usage.sqlite").exists())
        self.stage("--stage", self.home, expect=1)
        self.stage("--install", expect=1)

    def test_fresh_install_refuses_existing_tools_and_symlinks(self):
        self.bin.mkdir(parents=True)
        guard = self.bin / "capped-build"
        guard.write_text("installed")
        self.stage("--install", expect=1)
        self.assertEqual(guard.read_text(), "installed")
        self.assertFalse(self.state.exists())
        guard.unlink()
        guard.symlink_to(self.root / "missing")
        self.stage("--install", expect=1)
        self.assertFalse(self.state.exists())
        guard.unlink()
        self.stage("--install")
        self.assertTrue((self.state / "paused").is_file())

    def test_reviewers_are_private_and_inert(self):
        self.stage("--stage", self.home, "--with-reviewers")
        for entry in self.home.rglob("*"):
            if not entry.is_symlink():
                self.assertEqual(stat.S_IMODE(entry.stat().st_mode) & 0o077, 0)
            self.assertNotIn(entry.name, ("auth.json", ".openrouter_api_key", "player-login.json"))
        self.assertFalse((self.bin / "wb-bot-jev-tick").exists())
        self.assertIn(b"--live", self.call(self.bin / "wb-bot-jev", "--help"))
        self.assertIn(b"--live", self.call(self.bin / "wb-pi-tick"))
        self.call(self.bin / "wb-pi-tick", "--interactive", expect=1)
        with closing(sqlite3.connect(self.state / "players/jev-usage.sqlite")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM spend").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT * FROM pace").fetchall(), [(1, 0, None)])

    def test_read_only_assets_are_filtered_and_match_the_profile(self):
        # Exercise the path mapper without binding a port.
        self.addCleanup(setattr, sys, "path", list(sys.path))
        spec=importlib.util.spec_from_file_location("staged_web", HERE/"runtime/web.py")
        web=importlib.util.module_from_spec(spec)
        spec.loader.exec_module(web)
        assets = self.root/"assets"
        assets.mkdir()
        (assets/"manifest.json").write_bytes(b"{}")
        profile = self.root/"profile.json"
        data = dict(assets=str(assets), manifest=hashlib.sha256(b"{}").hexdigest())
        profile.write_text(json.dumps(data))
        web.archives = list(web.roots(profile))
        self.assertEqual(web.archives, [assets])
        data["manifest"] = "0"*64
        profile.write_text(json.dumps(data))
        self.assertEqual(list(web.roots(profile)), [])
        handler = object.__new__(web.Local)
        handler.directory = str(web.HB)
        self.assertEqual(handler.translate_path("/dist/manifest.json"), str(assets/"manifest.json"))
        index = "apps/holtburger-web/index.html"
        self.assertEqual(handler.translate_path("/"+index), str(web.HB/index))
        (assets/"alias").symlink_to(profile)
        for name in (".openrouter_api_key","auth.json","player-login.json","secret.key"):
            (assets/name).write_text("private")
        for path in ("/dist/.openrouter_api_key","/dist/auth.json","/dist/player-login.json",
                     "/dist/secret.key","/dist/alias","/scripts/serve.py",
                     "/apps/holtburger-web/rynth/cybernetic/jev_field.py"):
            self.assertEqual(handler.translate_path(path),str(web.R/"absent"))

    def test_interrupted_client_lookups_try_the_other_verified_release(self):
        self.addCleanup(setattr,sys,"path",list(sys.path))
        spec=importlib.util.spec_from_file_location("mapped_web",HERE/"runtime/web.py")
        web=importlib.util.module_from_spec(spec)
        spec.loader.exec_module(web)
        a,b=self.root/"a",self.root/"b"
        digest=hashlib.sha256(b"{}").hexdigest()
        for directory in (a,b):
            directory.mkdir()
            (directory/"manifest.json").write_bytes(b"{}")
            (directory/"pack").write_bytes(b"payload")
        web.archives=[web.matching_release(d,digest) for d in (a,b)]
        self.assertEqual(web.archives,[a,b])
        handler=object.__new__(web.Local)
        handler.directory=str(web.HB)
        self.assertEqual(handler.translate_path("/dist/pack"),str(a/"pack"))
        for broken in ("is_file","resolve"):
            original=getattr(Path,broken)
            def missing(path,*args,**kwargs):
                if path.is_relative_to(a): raise OSError(errno.EIO,"media unavailable")
                return original(path,*args,**kwargs)
            with self.subTest(broken=broken), patch.object(Path,broken,missing):
                self.assertIsNone(web.matching_release(a,digest))
                self.assertEqual(handler.translate_path("/dist/pack"),str(b/"pack"))
                self.assertEqual(handler.translate_path("/dist/absent"),str(web.R/"absent"))
        (a/"manifest.json").unlink()
        (a/"manifest.json").symlink_to(b/"manifest.json")
        self.assertIsNone(web.matching_release(a,digest))
        self.assertIsNone(web.matching_release(self.root/"unmounted",digest))
        self.assertIsNone(web.matching_release(b,"0"*64))

    def test_profile_selection_and_budget_offline(self):
        self.stage("--stage", self.home, "--with-reviewers")
        project = self.home / "projects/WorldBuilder-ACME-Edition"
        project.parent.mkdir()
        project.symlink_to(REPO, target_is_directory=True)
        node = shutil.which("node")
        self.assertIsNotNone(node, "Use the same Node 22 runtime as Holtburger")
        (self.state / "node/bin/node").symlink_to(node)
        assets = self.root / "assets"
        assets.mkdir()
        (assets / "manifest.json").write_bytes(b"{}")
        profile = self.root / "profile.json"
        profile.write_text(json.dumps(dict(world="test",revision="1",host="192.0.2.10",port=9000,
            bridge="ws://127.0.0.1:18080/", assets=str(assets),manifest=hashlib.sha256(b"{}").hexdigest())))
        login = self.root / "private-login.json"
        marker = secrets.token_hex(15)
        login.write_text(json.dumps(dict(account="mock",password=marker,name="Test")))
        login.chmod(0o644)
        self.assertNotIn(marker.encode(), self.call(self.bin / "wb-bot","select",profile,login,expect=1))
        self.assertFalse((self.state / "player-id").exists())
        login.chmod(0o600)
        output = self.call(self.bin / "wb-bot","select",profile,login)
        self.assertNotIn(marker.encode(), output)
        self.assertIn(b"remains paused", output)
        self.assertEqual(stat.S_IMODE((self.state/"player-login.json").stat().st_mode), 0o600)
        pilot = (self.state / "player-id").read_text().strip()
        with closing(sqlite3.connect(self.state / "players" / pilot / "campaign.sqlite")) as db:
            cfg,owner=db.execute("SELECT config,owner FROM campaign").fetchone()
            self.assertTrue(marker not in cfg)
            self.assertIsNone(owner)
            self.assertEqual(json.loads(cfg)["variant"],"player")
        self.assertTrue((self.state / "paused").exists())
        status = self.bin / "wb-bot"
        paused = self.call(status,"status")
        self.assertIn(b"Automatic play paused",paused)
        self.assertNotIn(marker.encode(),paused)
        (self.state / "paused").unlink()
        self.assertIn(b"Waiting for the next start check",self.call(status,"status"))
        (assets / "manifest.json").write_bytes(b"changed")
        for remove in (False, True):
            if remove: (assets / "manifest.json").unlink()
            waiting=self.call(status,"status")
            self.assertIn(b"Waiting for matching client assets",waiting)
            self.assertNotIn(marker.encode(),waiting)
            self.assertNotIn(str(assets).encode(),waiting)
        (self.state / "paused").touch()
        self.assertEqual(json.loads(self.call(self.bin / "wb-bot","encounters")), {"available":False})
        self.assertEqual(json.loads(self.call(self.bin / "wb-bot","portals")), {"available":False})
        self.assertEqual(json.loads(self.call(self.bin / "wb-bot","skills")), {"available":False})
        budget = json.loads(self.call(self.bin / "wb-pi-tick", "--budget"))
        self.assertEqual(budget["total24h"], "0")
        self.assertEqual(budget["model"], "meta/muse-ember")
        (self.state / "players/jev-usage.sqlite").unlink()
        self.assertIn(b"Unable to verify", self.call(self.bin / "wb-pi-tick", "--budget", expect=1))


if __name__ == "__main__":
    unittest.main()
