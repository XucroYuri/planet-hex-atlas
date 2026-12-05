# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2", "pillow>=10"]
# ///
"""Serve a local release and run its browser checks with the current Python interpreter."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
from threading import Thread

TESTS = Path(__file__).resolve().parent
DEFAULT_CHECKS = ['year-load.browser.py', 'year-playback.browser.py', 'year-layers.browser.py',
                  'map-focus.browser.py', 'resilience.browser.py',
                  'research-navigation.browser.py', 'experiment-undo.browser.py', 'standard-compare.browser.py',
                  'shell-theme.browser.py', 'workbench-theme.browser.py', 'research-theme.browser.py',
                  'offline.browser.py', 'cache-prune.browser.py', 'profile-navigation.browser.py', 'profile-continuity.browser.py',
                  'map-feedback.browser.py', 'map-hover.browser.py', 'search.browser.py', 'language-quality.browser.py']


class StaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('release', type=Path)
    parser.add_argument('checks', nargs='*', metavar='SCRIPT')
    args = parser.parse_args()
    if not (args.release / 'index.html').is_file():
        parser.error('release must contain index.html')
    checks = [TESTS / name for name in (args.checks or DEFAULT_CHECKS)]
    for path in checks:
        if path.parent != TESTS or not path.is_file():
            parser.error(f'Unknown browser check: {path.name}')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(StaticFiles, directory=args.release)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/'
            for path in checks:
                print(path.name, flush=True)
                subprocess.run([sys.executable, str(path), url], cwd=TESTS.parent, check=True)
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
