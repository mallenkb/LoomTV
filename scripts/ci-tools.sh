#!/usr/bin/env bash
# CI-only Linux x64 tools. Never ship these binaries in a LoomTV installer.
set -euo pipefail

cache="$HOME/.cache/loom-ci/$1"
bin=$(mktemp -d "$RUNNER_TEMP/loom-tools.XXXXXXXX")
mkdir -p "$cache"
fetch() {
  local file="$cache/$1" url="$2" sha="$3"
  if [[ ! -f "$file" ]]; then
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$url" -o "$file"
  fi
  # Verify restored entries as well as fresh downloads before use.
  printf '%s  %s\n' "$sha" "$file" | sha256sum --check -
}

case "$1" in
  ffmpeg)
    release=https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1
    fetch ffmpeg "$release/ffmpeg-linux-x64" e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99 &
    encoder=$!
    fetch ffprobe "$release/ffprobe-linux-x64" 4f231a1960d83e403d08f7971e271707bec278a9ae18e21b8b5b03186668450d
    wait "$encoder"
    install -m 755 "$cache/ffmpeg" "$cache/ffprobe" "$bin/"
    "$bin/ffmpeg" -version
    "$bin/ffprobe" -version
    ;;
  cargo-audit)
    name=cargo-audit-x86_64-unknown-linux-gnu-v0.22.2
    fetch cargo.tgz "https://github.com/rustsec/rustsec/releases/download/cargo-audit/v0.22.2/$name.tgz" ab28a1bdb54db4d5d8ad5981cf1f959410370b3d28250dbd35f6a44248620e39
    tar -xzf "$cache/cargo.tgz" -C "$bin" --strip-components=1 "$name/cargo-audit"
    "$bin/cargo-audit" --version | grep -Fx 'cargo-audit 0.22.2'
    ;;
  *) echo 'Expected ffmpeg or cargo-audit' >&2; exit 2 ;;
esac
echo "$bin" >> "$GITHUB_PATH"
