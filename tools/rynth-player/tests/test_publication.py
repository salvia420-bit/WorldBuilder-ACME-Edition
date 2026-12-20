"""Offline publication tests use scratch repositories and invented material."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import unittest


CHECK = Path(__file__).resolve().parents[1]/"check_publication.py"


class Publication(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.env = {k:v for k,v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(HOME=folder.name, GIT_CONFIG_NOSYSTEM="1")
        self.git("init", "-q")
        self.write("source.py", "print(5)")
        self.commit()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout

    def commit(self):
        self.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
                 "commit", "-q", "-m", "Fixture")

    def write(self, path, body):
        (self.root/path).write_text(body)
        self.git("add", "-f", "--", path)

    def run_check(self, status, *args):
        p = subprocess.run([sys.executable, "-B", CHECK, *args], cwd=self.root, env=self.env,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
        self.assertEqual(p.returncode, status)
        return p.stdout

    def test_only_the_index_is_checked_before_commit(self):
        marker = "sk-or-v1-" + "e"*64
        self.write("sample.py", marker)
        (self.root/"sample.py").write_text("clean")
        out = self.run_check(1)
        self.assertTrue(marker.encode() not in out)
        self.git("add", "sample.py")
        (self.root/"sample.py").write_text(marker)
        self.run_check(0)

    def test_block_deleted_secret_in_intermediate_commit(self):
        self.write("temporary.txt", "sk-or-v1-" + "1"*64)
        self.commit()
        self.git("rm", "-q", "temporary.txt")
        self.commit()
        self.run_check(1, "--range", "HEAD~2..HEAD")
        self.run_check(0, "--range", "HEAD~1..HEAD")

    def test_private_names_binary_symlinks_and_invalid_ranges_fail_closed(self):
        self.run_check(2, "--range", "missing..HEAD")
        for path, data in ((".openrouter_api_key","x"), ("auth.json","{}"), (".env",""),
                           ("auth.json.bak","{}"), (".env.production",""), ("login.json","{}"),
                           ("private-login.json","{}"), ("campaign.sqlite-wal",""), ("text.py","a\0b")):
            self.write(path, data)
            out = self.run_check(1)
            self.assertTrue(path.encode() not in out)
            self.git("rm", "-q", "-f", path)
        (self.root/"link").symlink_to("source.py")
        self.git("add", "link")
        self.run_check(1)


if __name__=="__main__":
    unittest.main()
