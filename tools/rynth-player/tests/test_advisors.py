"""Local-only tests for the explicit, opt-in reviewer boundary."""
from contextlib import redirect_stdout, redirect_stderr
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
APP = HERE.parents[1] / "external/holtburger/apps/holtburger-web"
sys.path.insert(0, str(APP / "rynth/cybernetic"))
import jev_review


class Advisors(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / ".local/state/wb-headless"
        self.root.mkdir(parents=True)
        self.marker = "sk-or-v1-"+"b2"*32
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", OPENROUTER_API_KEY=self.marker)
        self.addCleanup(os.umask, os.umask(0o077))
        self.addCleanup(setattr, sys, "path", list(sys.path))

    def test_jev_launcher_never_receives_or_passes_a_key(self):
        # A fake child reports only invariants. It has no provider code.
        folder = self.home / "projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web/rynth/cybernetic"
        folder.mkdir(parents=True)
        (self.root / "player-id").write_text("player-"+"a"*32)
        (self.root / "memory_guard.py").write_text("def optional_entry(): pass\ndef optional_ok(): return True\n")
        (folder / "jev_field.py").write_text(
            "import sys,os,json\n"
            "assert 'OPENROUTER_API_KEY' not in os.environ\n"
            "assert sys.stdin.read()==''\n"
            "print(json.dumps(sys.argv[2:]))\n")
        for flags in ([], ["--live", "--minutes", "2"]):
            result = subprocess.run([sys.executable, "-B", HERE / "launchers/wb-bot-jev", *flags],
                                    env=self.env, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            self.assertTrue(self.marker.encode() not in result.stderr+result.stdout)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stdout), ["--no-replay"]+(
                ["--live", "--private-key-file", "--minutes", "2"] if flags else []))

    def test_offline_key_file_option_refused(self):
        result = subprocess.run([sys.executable, "-B", APP/"rynth/cybernetic/jev_field.py",
                                 "player-test", "--private-key-file"], env=self.env, capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn(b"requires explicit --live", result.stderr)

    def test_pi_reads_only_private_pi_auth_and_never_inherits_env_credentials(self):
        stream = io.StringIO()
        with patch.dict(os.environ, self.env, clear=True), redirect_stdout(stream), redirect_stderr(stream):
            ns = runpy.run_path(str(HERE/"launchers/wb-pi-tick"))
            ns["overseer_env"].__globals__["WORK"] = self.root/"player-reviews"
            env = ns["overseer_env"]()
            self.assertNotIn("OPENROUTER_API_KEY", env)
            agent = self.root/"pi-agent"
            agent.mkdir()
            auth = agent/"auth.json"
            # A stub replaces the only possible HTTP transport.
            with patch.object(jev_review, "request", return_value={"data":{"limit_remaining":"2.4"}}) as request:
                self.assertIsNone(ns["key_usage"]())
                auth.write_text(json.dumps(dict(openrouter=dict(type="api_key", key=self.marker))))
                auth.chmod(0o644)
                self.assertIsNone(ns["key_usage"]())
                request.assert_not_called()
                auth.chmod(0o600)
                self.assertEqual(str(ns["key_usage"]()["limit_remaining"]), "2.4")
                self.assertTrue(request.call_count == 1)
                self.assertTrue(request.call_args.args == ("key",self.marker))
                request.return_value={"data":{"limit_remaining":None}}
                self.assertIsNone(ns["key_usage"]())
                auth.write_text(json.dumps(dict(openrouter=dict(type="api_key",key="!untrusted"))))
                self.assertIsNone(ns["key_usage"]())
                self.assertTrue(request.call_count == 2)
            self.assertTrue(self.marker not in stream.getvalue())

    def test_read_only_advisory_policy(self):
        import types
        source = HERE/"runtime/reviewer.py"
        proj = self.root / "app"
        (proj/"rynth/cybernetic").mkdir(parents=True)
        policy = proj / "rynth/cybernetic/player_ranking.js"
        policy.write_bytes((APP/"rynth/cybernetic/player_ranking.js").read_bytes())
        mock = types.SimpleNamespace(APP=proj,R=self.root,PILOT="player-test",CAMP=self.root)
        with patch.dict(sys.modules,{"player_runtime":mock, "memory_guard":types.SimpleNamespace()}):
            mod=runpy.run_path(str(source))
        self.assertNotIn("promote", mod)
        d=mod["WORK"]
        d.mkdir(parents=True)
        import hashlib
        (d/"base").write_text(hashlib.sha256(policy.read_bytes()).hexdigest())
        proposal = d/policy.name
        old = policy.read_text()
        change = old.replace("peer: 80", "peer: 81")
        self.assertNotEqual(old,change)
        proposal.write_text(change)
        self.assertEqual(mod["validate"](), change)
        proposal.write_text(change + "\n//extra edit")
        with self.assertRaises(ValueError):
            mod["validate"]()
        self.assertEqual(policy.read_text(),old)
        proposal.unlink()
        proposal.symlink_to(policy)
        with self.assertRaises(ValueError):
            mod["prepare"]()


if __name__ == "__main__":
    unittest.main()
