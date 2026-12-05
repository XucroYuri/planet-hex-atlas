"""Package one immutable static release, retaining the immediately preceding release for open tabs."""

import argparse
import base64
import hashlib
import html
import json
import os
import re
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path

if __package__:
    from .open_data_bundle import build as build_open_data
else:
    from open_data_bundle import build as build_open_data

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / 'web'
# Bump when packaging rules change so that identical assets still get a new snapshot.
PACKAGING_VERSION = 8


def link_or_copy(source, target):
    # Previous releases are immutable. Their artifacts may be hard-linked to one another.
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


def content_security_policy(page):
    inline_scripts = re.findall(r'<script(?![^>]*\bsrc=)(?![^>]*application/ld\+json)[^>]*>(.*?)</script>', page, re.S)
    script_hashes = ' '.join(f"'sha256-{base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()}'" for script in inline_scripts)
    csp = "default-src 'self'; script-src 'self'"
    if script_hashes:
        csp += f' {script_hashes}'
    return csp + ("; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; "
                  "connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; "
                  "base-uri 'self'; form-action 'self' https://github.com; frame-ancestors 'none'")


def package(destination):
    destination.mkdir(exist_ok=True, parents=True)
    files = sorted(path for path in PUBLIC.rglob('*') if path.is_file()
                   and path.relative_to(PUBLIC).parts[:2] != ('data', 'downloads'))
    entries = {path.relative_to(PUBLIC).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
    identity = {'version': PACKAGING_VERSION, 'assets': entries}
    digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:16]
    final = destination / digest
    if (final / 'release.json').is_file():
        return final
    with tempfile.TemporaryDirectory(prefix='.building-', dir=destination) as directory:
        work = Path(directory) / digest
        _write_release(work, final, entries)
        # Publish only a complete stage. A concurrent build can publish the same digest first.
        try:
            work.rename(final)
        except OSError:
            if not (final / 'release.json').is_file():
                raise
    return final


def _write_release(work, final, entries):
    digest = final.name
    subpath = f'/r/{digest}/'
    assets = work/'r'/digest
    assets.mkdir(parents=True)
    page = None
    public_bytes = 0
    for relative, expected in entries.items():
        payload = (PUBLIC / relative).read_bytes()
        if hashlib.sha256(payload).hexdigest() != expected:
            raise ValueError(f'Source changed during packaging: {relative}')
        public_bytes += len(payload)
        if relative == 'index.html':
            page = payload.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n')
        else:
            target = assets / relative
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(payload)
    if page is None:
        raise FileNotFoundError(PUBLIC / 'index.html')
    previous = sorted(
        (path for path in final.parent.iterdir() if path != final
         and not path.name.startswith('.building-') and (path / 'release.json').is_file()),
        key=lambda path: path.stat().st_mtime, reverse=True,
    )
    previous_id = None
    previous_page = None
    if previous:
        prior = previous[0]
        previous_id = json.loads((prior/'release.json').read_text())['snapshot']
        if previous_id != digest and (prior/'r'/previous_id).is_dir():
            shutil.copytree(prior/'r'/previous_id,work/'r'/previous_id,copy_function=link_or_copy)
            # The snapshot root was served from the release root. Keep that page at its rollback URL.
            if (prior/'index.html').is_file():
                rollback = work / 'r' / previous_id / 'index.html'
                shutil.copyfile(prior / 'index.html', rollback)
                previous_page = rollback.read_text()
    page = page.replace('<head>',f'<head>\n  <base href="{html.escape(subpath)}">',1)
    page = page.replace('href="./" class="brand"','href="/" class="brand"')
    (work/'index.html').write_text(page)
    if (assets / 'data' / 'atlas.json').is_file():
        build_open_data(assets / 'data' / 'downloads' / 'orbis-open-data.zip', data=assets / 'data')
    if (assets / 'sw.js').is_file():
        shutil.copyfile(assets / 'sw.js', work / 'sw.js')
    (work/'404.html').write_text('<!doctype html><html lang="en"><meta charset="utf-8"><title>Orbis Atlas · 404</title><p>Resource unavailable. <a href="/">Open the current atlas</a>.</p></html>')
    csp = content_security_policy(page)
    security = ('/*\n'
                '  X-Content-Type-Options: nosniff\n'
                '  X-Frame-Options: DENY\n'
                '  Strict-Transport-Security: max-age=31536000; includeSubDomains\n'
                '  Cross-Origin-Opener-Policy: same-origin\n'
                '  Cross-Origin-Resource-Policy: same-origin\n'
                '  X-XSS-Protection: 0\n'
                '  Referrer-Policy: strict-origin-when-cross-origin\n'
                '  Permissions-Policy: geolocation=(), microphone=(), camera=(), payment=()\n'
                f'  Content-Security-Policy: {csp}\n')
    if previous_page is not None:
        previous_csp = content_security_policy(previous_page)
        if previous_csp != csp:
            # Replace the general policy only at the rollback URL so each page uses its own script hashes.
            security += (f'\n/r/{previous_id}/\n'
                         '  ! Content-Security-Policy\n'
                         f'  Content-Security-Policy: {previous_csp}\n')
    (work/'_headers').write_text('/\n  Cache-Control: public, max-age=0, must-revalidate\n/release.json\n  Cache-Control: public, max-age=0, must-revalidate\n/r/*\n  Cache-Control: public, max-age=31536000, immutable\n  X-Content-Type-Options: nosniff\n' + security)
    aliases = []
    for child in sorted(assets.iterdir()):
        # Service-worker scripts must be served directly, never through a redirect.
        if child.name == 'sw.js':
            continue
        if child.is_dir():
            aliases.append(f'/{child.name}/* {subpath}{child.name}/:splat 302')
        else:
            aliases.append(f'/{child.name} {subpath}{child.name} 302')
    (work/'_redirects').write_text('\n'.join(aliases)+'\n')
    asset_count=sum(p.is_file() for p in work.rglob('*'))+1
    largest=max((p.stat().st_size,p.name) for p in work.rglob('*') if p.is_file())
    if asset_count>20000 or largest[0]>25*1024**2:
        raise ValueError(f'Pages Free packaging limit exceeded: {asset_count} files, largest {largest}')
    manifest={'snapshot':digest,'previous':previous_id,'builtAt':datetime.now(timezone.utc).isoformat(timespec='seconds'),
              'assets':len(entries),'deployFiles':asset_count,
              'publicBytes':public_bytes,'maxFileBytes':largest[0],
              'entry':'/','assetBase':subpath,'sha256':entries}
    manifest['sha256']['index.html']=hashlib.sha256((work/'index.html').read_bytes()).hexdigest()
    (work/'release.json').write_text(json.dumps(manifest,separators=(',',':'))+'\n')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--releases',type=Path,default=ROOT/'.releases')
    print(package(parser.parse_args().releases))
