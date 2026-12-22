"""Serve the client and one matching asset release on loopback, read-only."""
import argparse, hashlib, json, sys
from pathlib import Path
from http.server import ThreadingHTTPServer
R=Path(__file__).resolve().parent
repo = R.parents[2] if R.parts[-3:]==('tools','rynth-player','runtime') else Path.home()/'projects/WorldBuilder-ACME-Edition'
HB=(repo/'external/holtburger').resolve()
APP=HB/'apps/holtburger-web'
sys.path.insert(0,str(HB/'scripts'))
import serve
def matching_release(directory,digest):
    try:
        root=directory.resolve(strict=True)
        manifest=(root/'manifest.json').resolve(strict=True)
        if not manifest.is_relative_to(root) or not manifest.is_file():
            return
        with manifest.open('rb') as source:
            if hashlib.file_digest(source,'sha256').hexdigest()==digest:
                return root
    except (OSError,RuntimeError):
        # A disconnected disk can still have an entry in the mount table.
        return

def roots(profile_path=None):
    profile=json.loads((profile_path or R/'player.json').read_text())
    if profile.get('assets'):
        d=matching_release(Path(profile['assets']),profile['manifest'])
        if d is not None:
            yield d
        return
    for i in (1,2):
        disk=Path(f'/mnt/wbterminal{i}')
        d=disk/'wbterminal-ssd-archive-2026-11-29/ssd-home-snapshot/hb-serve/dist/current'
        try:
            if disk.is_mount():
                match=matching_release(d,profile['manifest'])
                if match is not None:
                    yield match
        except OSError:
            pass
class Local(serve.Handler):
    def translate_path(self,path):
        # Use the repository's range and compression handlers but never update
        # the archived _health.json or expose the rest of the checkout.
        f=Path(super().translate_path(path))
        if f.is_relative_to(APP):
            rel=f.relative_to(APP)
            if (any(part.startswith('.') or part in ('tests','docs','node_modules') for part in rel.parts)
                    or f.name in ('player.json','player-id','auth.json') or
                    f.name.startswith(('private-login','player-login','campaign.sqlite','jev-usage.sqlite'))):
                return str(R/'absent')
            if rel.as_posix()!='live-api/contract.mjs' and rel.suffix in ('.sql','.sqlite','.tsv','.zip','.py','.md','.mjs','.key','.pem'):
                return str(R/'absent')
        if f.is_relative_to(APP) and f.resolve()==f and f.is_file():
            return str(f)
        if f.is_relative_to(HB/'dist'):
            rel=f.relative_to(HB/'dist')
            if (any(part.startswith('.') for part in rel.parts)
                    or f.name in ('auth.json','player.json','player-id') or
                    f.name.startswith(('private-login','player-login','campaign.sqlite','jev-usage.sqlite')) or
                    rel.suffix in ('.sqlite','.key','.pem')):
                return str(R/'absent')
            for d in archives:
                file=d/rel
                try:
                    if file.is_file() and file.resolve(strict=True).is_relative_to(d):
                        return str(file)
                except (OSError,RuntimeError):
                    # If one mounted release disappears during this session,
                    # a second verified copy can still answer the request.
                    continue
        return str(R/'absent')
    def log_message(self,fmt,*args):
        if len(args)>1 and str(args[1]).startswith(('4','5')):
            print('HTTP',args[1],flush=True)
if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument('--profile',type=Path,help='Path to the separate client profile')
    archives=list(roots(parser.parse_args().profile))
    if not archives: raise SystemExit('Missing game archive')
    ThreadingHTTPServer(('127.0.0.1',18765),Local).serve_forever()
