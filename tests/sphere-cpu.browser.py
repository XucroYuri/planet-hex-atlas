# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Compare two local production globe modules on the same real relief texture.

uv run --no-project --with playwright python tests/sphere-cpu.browser.py --baseline-dir PATH_TO_FROZEN_WEB
"""
import argparse
from contextlib import ExitStack
import functools
import http.server
import json
from pathlib import Path
import tempfile
import threading

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


SETUP = r"""async () => {
  const [before, after] = await Promise.all([import('/before/js/globe.js'), import('/after/js/globe.js')]);
  const source = new Image();
  source.src = '/after/data/relief.webp';
  await source.decode();
  const surface = document.createElement('canvas');
  surface.width = 2048; surface.height = 1024;
  const pen = surface.getContext('2d', { willReadFrequently: true });
  pen.drawImage(source, 0, 0, 2048, 1024);
  const pixels = pen.getImageData(0, 0, 2048, 1024).data;
  function create(Globe) {
    const globe = Object.create(Globe.prototype);
    globe.raster = document.createElement('canvas');
    globe.pixels = pixels;
    return globe;
  }
  const globes = [create(before.Globe), create(after.Globe)];
  const get = globe => globe.raster.getContext('2d').getImageData(0, 0, globe.raster.width, globe.raster.height).data;
  const hash = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  function step(i, mode) {
    const lon = -170 + (i * 3.7) % 340;
    if (mode === 'horizontal') return [21, lon];
    if (mode === 'diagonal') return [21 + i * .09, lon];
    return [21 + Math.floor(i / 2) * .09, lon];
  }
  return {
    async correctness() {
      const results = [];
      for (const diameter of [32, 33, 100, 430, 431, 760, 1120]) {
        for (const [lat, lon] of [[0, 0], [0, 1], [0, -179.999], [45, 180], [46, -180], [45, 90], [45, -90], [-90, 0], [-90, 90], [90, 0], [90, 1]]) {
          for (const globe of globes) globe.shadeSphere(diameter, lat, lon);
          const hashes = await Promise.all(globes.map(globe => hash(get(globe))));
          if (hashes[0] !== hashes[1]) throw Error(`Pixel mismatch: ${diameter}/${lat}/${lon}`);
          results.push(hashes[0]);
        }
      }
      return { frames: results.length, digest: await hash(new TextEncoder().encode(results.join(''))) };
    },
    timing(diameter, mode, cycles) {
      const result = [[], []];
      for (let batch = -1; batch < cycles; batch++) {
        for (const arm of batch % 2 ? [1, 0] : [0, 1]) {
          const globe = globes[arm];
          globe.raster.width = 0;
          let total = 0;
          for (let i = 0; i < 8; i++) {
            const [lat, lon] = step(i, mode);
            const start = performance.now();
            globe.shadeSphere(diameter, lat, lon);
            total += performance.now() - start;
          }
          if (batch >= 0) result[arm].push(total);
        }
      }
      return result;
    },
  };
}"""


def run(baseline):
    with tempfile.TemporaryDirectory(prefix='orbis-sphere-') as temporary, ExitStack() as stack:
        folder = Path(temporary)
        (folder / 'before').symlink_to(Path(baseline).resolve(), target_is_directory=True)
        (folder / 'after').symlink_to(ROOT / 'web', target_is_directory=True)
        handler = functools.partial(Quiet, directory=folder)
        server = stack.enter_context(http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        with sync_playwright() as p:
            browser = p.chromium.launch(channel='chrome', headless=True)
            page = browser.new_page(viewport={'width': 1280, 'height': 900}, service_workers='block')
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.evaluate(f'async () => {{ window.sphere = await ({SETUP})(); }}')
            correctness = page.evaluate('() => sphere.correctness()')
            print(f'Chrome {browser.version}: {correctness["frames"]} exact RGBA frames; digest {correctness["digest"]}', flush=True)
            report = {}
            for diameter in [430, 760, 1120]:
                for mode in ['horizontal', 'mixed', 'diagonal']:
                    values = page.evaluate('([d, m]) => sphere.timing(d, m, 5)', [diameter, mode])
                    totals = list(map(sum, values))
                    report[f'{diameter}-{mode}'] = {'before_ms': totals[0], 'after_ms': totals[1],
                        'speedup': totals[0] / totals[1], 'batches': len(values[0]), 'frames': len(values[0]) * 8}
                    print(diameter, mode, *(round(value, 2) for value in totals), f'{totals[0]/totals[1]:.2f}×', flush=True)
            browser.close()
            print(json.dumps(report))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-dir', type=Path, required=True, help='Unpackaged web directory from before this change')
    run(parser.parse_args().baseline_dir)
