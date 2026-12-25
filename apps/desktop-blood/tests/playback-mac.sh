#!/bin/bash
# Real bundled libmpv, synthetic video, no window or audio device.
set -euo pipefail
cd "$(dirname "$0")/.."
app="$PWD/out/LoomTV Blood.app/Contents"
tmp=$(mktemp -d "/tmp/loom-playback.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
ulimit -c 0
umask 077
unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY
export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
export HOME="$tmp" XDG_STATE_HOME="$tmp" TMPDIR="$tmp"
cat >"$tmp/sample.srt" <<'SUBTITLES'
1
00:00:00,100 --> 00:00:02,899
First

2
00:00:02,900 --> 00:00:05,099
Second

3
00:00:05,100 --> 00:00:07,900
Third
SUBTITLES
sed s/Second/Alternate/ "$tmp/sample.srt" >"$tmp/second.srt"
"$app/Resources/ffmpeg/mac/ffmpeg" -nostdin -loglevel error \
  -f lavfi -i testsrc2=size=320x180:rate=24 -f lavfi -i sine=frequency=440:sample_rate=48000 \
  -map 0:v -map 1:a -map 1:a -c:v mpeg4 -g 12 -c:a aac -ac 2 -t 9 -threads 2 "$tmp/sample.mkv"
"$app/Resources/ffmpeg/mac/ffmpeg" -nostdin -loglevel error -i "$tmp/sample.mkv" \
  -map 0:v -map 0:a:0 -c:v libx264 -threads 2 -preset ultrafast -g 24 -sc_threshold 0 -c:a copy \
  -hls_time 1 -hls_playlist_type vod -hls_segment_filename "$tmp/clip-%02d.ts" "$tmp/index.m3u8"

cat >"$tmp/tls.cnf" <<'CFG'
[req]
prompt = no
distinguished_name = name
x509_extensions = fixture
[name]
CN = 127.0.0.1
[fixture]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:TRUE
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
extendedKeyUsage = serverAuth
CFG
/usr/bin/openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 -config "$tmp/tls.cnf" \
  -keyout "$tmp/key.pem" -out "$tmp/fixture.pem" 2>"$tmp/openssl.log"
/usr/bin/openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 -config "$tmp/tls.cnf" \
  -keyout "$tmp/other-key.pem" -out "$tmp/other.pem" 2>>"$tmp/openssl.log"

# Exercise the bundled range reader and the real libmpv callback. The only
# available bytes are the generated video. No Stremio process or peers.
xcrun clang -fobjc-arc -framework Foundation tests/player-service.m -o "$tmp/reader"
"$tmp/reader"
probe="$tmp/Probe.app/Contents"
worker="$probe/Resources/Server/workers"
mkdir -p "$probe/MacOS" "$probe/Helpers" "$worker"
ln -s "$app/Helpers/loom-node" "$probe/Helpers/loom-node"
ln -s "$app/Resources/Server/workers/stremio-file.mjs" "$worker/range.mjs"
cp tests/service-fixture.mjs "$worker/stremio-file.mjs"
plutil -create xml1 "$probe/Info.plist"
plutil -insert CFBundleExecutable -string probe "$probe/Info.plist"
plutil -insert CFBundlePackageType -string APPL "$probe/Info.plist"
xcrun clang -std=c17 -fobjc-arc -Wno-deprecated-declarations -I native/mpv-headers -framework AppKit \
  -framework CoreImage -framework QuartzCore -framework OpenGL -framework IOKit -framework MediaPlayer -framework CoreMedia \
  -framework AVFoundation tests/playback-mac.m -o "$probe/MacOS/probe"
cd "$tmp"
# Use the kernel's ephemeral port allocation. The handler can serve only the
# fixture assets, never directory listings, test binaries or private keys.
python3 -I - "$app/Resources/mpv/lib/libmpv.dylib" "$app" <<'PYTHON'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import ssl
import subprocess
import sys
import threading

# Exercise the packaged subtitle extractor and matcher before sending its
# result to the same bridge that drives native playback below.
app = Path(sys.argv[2])
def stamp(ms):
    return f'00:{ms // 60000:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'

for filename, shift in [('embedded.srt', 0), ('early.srt', -1250)]:
    with open(filename, 'w', encoding='utf-8') as track:
        for n in range(10):
            start = 3000 + n * 8000 + shift
            print(n + 1, f'{stamp(start)} --> {stamp(start + 1000)}',
                  f'Example dialogue number {n + 1}', '', file=track, sep='\n')
subprocess.run([app / 'Resources/ffmpeg/mac/ffmpeg', '-nostdin', '-loglevel', 'error',
                '-f', 'lavfi', '-i', 'color=s=320x180:r=12:d=80', '-i', 'embedded.srt',
                '-c:v', 'mpeg4', '-threads', '2', '-c:s', 'srt', 'align.mkv'], check=True, timeout=20)
job = dict(operation='align', video=str(Path('align.mkv').resolve()),
           source=str(Path('early.srt').resolve()), reference=0)
answer = json.loads(subprocess.check_output(
    [app / 'Helpers/loom-node', app / 'Resources/Server/workers/captions.mjs'],
    input=json.dumps(job).encode(), timeout=20))
if answer != {'matched': True, 'ms': 1250}:
    raise SystemExit('Packaged subtitle worker did not detect the synthetic offset')

files = {'/index.m3u8': (Path('index.m3u8').read_bytes(), 'application/vnd.apple.mpegurl')}
files['/stream?sample=1'] = files['/index.m3u8']
for clip in Path('.').glob('clip-*.ts'):
    files['/' + clip.name] = (clip.read_bytes(), 'video/mp2t')
requested = set()
plaintext = set()
untrusted = set()

def playlist(url):
    return (f'#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n{url}\n#EXT-X-ENDLIST\n'.encode(),
            'application/vnd.apple.mpegurl')

class Media(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.server == trap:
            plaintext.add(self.path)
        if self.server == other:
            untrusted.add(self.path)
        if self.path == '/redirect.ts':
            requested.add(self.path)
            self.send_response(302)
            self.send_header('Location', cleartext_url)
            self.end_headers()
            return
        if self.path not in files:
            self.send_error(404)
            return
        content, kind = files[self.path]
        self.send_response(200)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(content)))
        self.end_headers()
        self.wfile.write(content)
        requested.add(self.path)

tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain('fixture.pem', 'key.pem')
wrong_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
wrong_tls.load_cert_chain('other.pem', 'other-key.pem')
def loopback():
    return ThreadingHTTPServer(('127.0.0.1', 0), Media)

with loopback() as server, loopback() as trap, loopback() as other:
    files['/local.m3u8'] = playlist(Path('clip-00.ts').resolve().as_uri())
    cleartext_url = f'http://127.0.0.1:{trap.server_port}/clip-00.ts'
    files['/cleartext.m3u8'] = playlist(cleartext_url)
    files['/downgrade.m3u8'] = playlist('redirect.ts')
    files['/untrusted.m3u8'] = playlist(f'https://127.0.0.1:{other.server_port}/clip-00.ts')
    other.socket = wrong_tls.wrap_socket(other.socket, server_side=True)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    workers = [threading.Thread(target=s.serve_forever, daemon=True) for s in (server, trap, other)]
    for worker in workers:
        worker.start()
    try:
        url = f'https://127.0.0.1:{server.server_port}/index.m3u8'
        result = subprocess.run(['./Probe.app/Contents/MacOS/probe', sys.argv[1], url, str(Path('fixture.pem').resolve()),
                                 str(Path('other.pem').resolve()), str(answer['ms'])], timeout=45)
        if result.returncode:
            raise SystemExit(1)
        if untrusted:
            raise SystemExit('Unexpected request to untrusted server')
        if plaintext:
            raise SystemExit('Unexpected HTTP request')
        if not {'/index.m3u8', '/stream?sample=1', '/clip-00.ts', '/clip-01.ts', '/local.m3u8', '/cleartext.m3u8',
                '/downgrade.m3u8', '/redirect.ts', '/untrusted.m3u8'} <= requested:
            raise SystemExit('Incomplete HLS fixture requests')
    finally:
        server.shutdown()
        trap.shutdown()
        other.shutdown()
        for worker in workers:
            worker.join()
PYTHON
