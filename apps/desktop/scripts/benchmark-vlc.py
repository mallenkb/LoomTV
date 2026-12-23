"""Compare visible macOS LibVLC playback at 24 fps and flag regressions.

Give the runner three trusted VLC.app paths and local 1080p and 2160p HEVC
clips at least six seconds long. Use --check to re-evaluate a saved run.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
from statistics import median
import subprocess
import tempfile

BUILDS = ('stock', 'before', 'after')
CLIPS = ('1080', '2160')
MODULE = 'Contents/MacOS/plugins/libcaopengllayer_plugin.dylib'


def digest(path):
    with path.open('rb') as file:
        return hashlib.sha256(file.read()).hexdigest()


def valid(row):
    # LibVLC's picture statistics update in batches. Reject incomplete intervals.
    if row['build'] == 'stock':
        rendered = row['stockDraws'] >= 84
    else:
        rendered = row['submitted'] >= 100 and row['hw'] == 1
        if row.get('compareMetal'):
            # Same plugin with Metal off/on. Verify real composition on both sides.
            metal = row.get('metal', -1)
            rendered &= row['direct'] == 0 and (metal >= 84 if row['build'] == 'after' else metal == 0)
        else:
            rendered &= row['direct'] > 0
    return (row['visible'] == row['layerReady'] == 1 and 0 < row['first'] < 1000
            and 3.9 <= row['steadyElapsed'] <= 4.1 and row['steadyCPU'] > 0
            and row['steadyDisplayed'] >= 84 and rendered)


def check(rows, limit, require_direct=False):
    keys = {(r['build'], r['clip'], r['trial']) for r in rows}
    trials = {r['trial'] for r in rows}
    if (len(trials) < 3 or len(keys) != len(rows) or
            keys != {(b, c, i) for b in BUILDS for c in CLIPS for i in trials} or
            len({(r['width'], r['height'], r['scale']) for r in rows}) != 1 or
            len({bool(r.get('compareMetal')) for r in rows}) != 1 or
            not all(map(valid, rows))):
        raise SystemExit('Incomplete or inconsistent run. Supply at least three matched trials.')
    errors = []
    for clip in CLIPS:
        groups = {b: [x for x in rows if x['clip'] == clip and x['build'] == b] for b in BUILDS}
        def measure(build, key):
            return median(x[key] for x in groups[build])
        for b in BUILDS:
            print(clip, b, *(f'{k}={measure(b,k):.2f}' for k in ('steadyCPU','cpu','rss','first')))
        for row in groups['after']:
            # New plugins report disjoint counters. A frame may arrive between
            # reading the older direct and submitted totals in a live player.
            composed = row.get('composed', row['submitted'] - row['direct'])
            if require_direct and (composed != 0 or row['missed'] != 0):
                errors.append(f"{clip}p trial {row['trial']} had a fallback or missed submission")
        for key in ('steadyCPU', 'rss', 'first'):
            change = 100 * (measure('after', key) / measure('before', key) - 1)
            if change > limit:
                errors.append(f'{clip}p {key} increased {change:.1f}%')
        for key in ('missed', 'dropped', 'stalls>16ms'):
            if sum(x[key] for x in groups['after']) > sum(x[key] for x in groups['before']):
                errors.append(f'{clip}p more {key} events')
    if errors:
        raise SystemExit('\n'.join(errors))


def run(args, probe):
    apps = {b: getattr(args, b).resolve() for b in BUILDS}
    clips = {'1080': args.hd.resolve(), '2160': args.uhd.resolve()}
    if len({digest(app / 'Contents/MacOS/lib/libvlc.dylib') for app in apps.values()}) != 1:
        raise SystemExit('Use matching LibVLC versions.')
    hashes = {k: digest(v / MODULE) for k, v in apps.items()}
    hashes.update({k: digest(v) for k, v in clips.items()})
    if args.compare_metal:
        if apps['before'] != apps['after'] or hashes['stock'] == hashes['after']:
            raise SystemExit('Supply the same LoomTV runtime for --before and --after, plus stock VLC.')
    elif len(set(hashes[b] for b in BUILDS)) != 3:
        raise SystemExit('Expected three different renderer plugins.')
    source = Path(__file__).resolve().parents[1] / 'native/libvlc/benchmark-visible.m'
    subprocess.run(['clang', '-O2', '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'QuartzCore',
                    '-framework', 'IOSurface', source, '-o', probe], check=True)
    env = dict(os.environ)
    env.pop('LARGE_PANEL', None)
    env.pop('LOOMTV_PROBE_COMPOSED', None)
    if args.compare_metal:
        env['LOOMTV_PROBE_COMPOSED'] = '1'
    if args.large:
        env['LARGE_PANEL'] = '1'
    output = subprocess.check_output([probe], env=env, text=True)
    coords = output.split()[0].split('=')[1].split(',')
    print(output.strip(), flush=True)
    args.out.mkdir(parents=True, exist_ok=False)
    (args.out / 'hashes.json').write_text(json.dumps(hashes, indent=2))
    rows = []
    for i in range(args.runs):
        shift = i % len(BUILDS)
        for clip, media in clips.items():
            for b in BUILDS[shift:] + BUILDS[:shift]:
                name = f'{b}-{clip}-{i+1}'
                if args.compare_metal:
                    env['LOOMTV_VLC_METAL'] = '1' if b == 'after' else '0'
                result = subprocess.run([probe, apps[b], media, b, *coords], text=True, timeout=25,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                (args.out / (name + '.log')).write_text(result.stdout)
                row = {k: float(v) for k, v in re.findall(r'([\w>]+)=(-?[0-9.]+)', result.stdout)}
                row.update(build=b, clip=clip, trial=i+1, width=int(coords[2]), height=int(coords[3]))
                if args.compare_metal:
                    row['compareMetal'] = True
                if result.returncode or not valid(row):
                    raise SystemExit(f'Invalid trial. See {name}.log')
                rows.append(row)
                (args.out / 'samples.json').write_text(json.dumps(rows, indent=2))
                print(name, row['steadyCPU'], 'ms', flush=True)
    return rows


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', type=Path, help='Read existing samples.json without starting playback')
    for name in (*BUILDS, 'hd', 'uhd', 'out'):
        parser.add_argument('--' + name, type=Path)
    parser.add_argument('--large', action='store_true', help='Require at least 960 × 540 points')
    parser.add_argument('--runs', type=int, default=3)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--compare-metal', action='store_true',
                      help='Compare OpenGL and Metal on rotated BT.709 HEVC using the same LoomTV runtime')
    mode.add_argument('--require-direct', action='store_true',
                      help='Reject fallback or missed submissions in the updated build')
    parser.add_argument('--limit-percent', type=float, default=15, help='Median regression threshold')
    args = parser.parse_args()
    if args.check:
        samples = json.loads(args.check.read_text())
        if args.compare_metal and not all(row.get('compareMetal') for row in samples):
            parser.error('Expected a Metal comparison recorded with --compare-metal.')
        check(samples, args.limit_percent, args.require_direct)
    else:
        if args.runs < 3 or not all(getattr(args,k) for k in (*BUILDS, 'hd', 'uhd', 'out')):
            parser.error('Supply --stock --before --after --hd --uhd --out and at least three runs.')
        with tempfile.TemporaryDirectory() as temp:
            check(run(args, Path(temp) / 'probe'), args.limit_percent, args.require_direct)
