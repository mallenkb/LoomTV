# LoomTV desktop in Blood

This experimental Apple Silicon client runs alongside LoomTV Electron. Blood handles the interface, local library, profiles and playback controls. Objective-C connects Blood to macOS, libmpv and WebKit. The app bundles the existing Node media server, libmpv, FFmpeg and FFprobe.

## Build

Use macOS 15 or newer, Xcode Command Line Tools 16.3 or newer, Git, standalone arm64 Node.js with TypeScript stripping and SQLite, and the workspace's pinned pnpm. The development build used Node 26.15.1. A Node binary linked to Homebrew libraries cannot be redistributed by this build script.

From the repository root, install the workspace dependencies and build the app.

```sh
corepack pnpm install --frozen-lockfile
bash apps/desktop-blood/build.sh
open "apps/desktop-blood/out/LoomTV Blood.app"
```

The pnpm shortcuts are `desktop:blood:build` and `desktop:blood`. The first build fetches Blood 0.0.22, verifies the compiler archive and fetches the locked libraries. Set `BLOOD_BIN` to use an existing compiler. The build uses the pinned desktop runtime archives and signs the app locally. It does not publish or notarize it.

## Local library

- Use Command-Shift-O to add a folder, Command-O to play a file, Command-R to rescan or Command-K to find a title or command. Automatic scans wait for playback to finish. Large directories can still delay the interface.
- The scanner recognizes episode names such as `S01E03` and `1x03`. Place `Title-poster.jpg` or `Title.jpg` beside `Title.mkv`, or use a shared `poster` or `folder` image. Hidden files and symlinks inside a folder are skipped.
- Open a title to manage lists, edit metadata, choose artwork or organize the video. Moving a video leaves separate subtitles and artwork in place. Cinemeta lookup sends the title you approve to the provider.
- In Settings, choose a local profile, manage history, change the accent, enable autoplay or back up profiles. Local profiles are for organization. They do not restrict access. Backups include paths and history and exclude videos, metadata edits, skip markers and the server database.
- The app keeps local preferences in `$XDG_STATE_HOME/loomtv-blood` or `~/.local/state/loomtv-blood`. These files are independent of the Electron library.

## Playback and online sources

The player uses bundled libmpv, with an external mpv fallback. Use Space to pause, Left or Right to seek, F for full screen and Escape to stop. Playback controls include track selection, speed, subtitle timing, chapter navigation and manual skip markers. Set `LOOMTV_MPV_PATH` to select an external mpv executable.

Live TV reads local or HTTPS M3U playlists with HTTPS channels. Discover supports Cinemeta and trusted Stremio manifests with direct HTTPS streams. Downloads saves a direct video URL to a location you choose. Photos shows a selected folder and uses Quick Look for previews.

## Server

Start the server locally and use the admin window to configure the owner and media folders. The server stores its own data under `~/Library/Application Support/LoomTV Blood/Server`. LAN sharing is a separate opt-in start mode after setup. The server stops when the app exits.

Connect to a remote HTTPS server or use the running Electron server on this Mac. The WebKit viewer handles server sign-in, browsing and playback. Closing the viewer ends its temporary session. Local profiles, history and lists do not sync to the server.

## Remaining differences

The Blood client currently targets Apple Silicon only. The Electron and Blood apps do not yet have equivalent add-on coverage, library synchronization, automatic skip detection, platform support or update and distribution workflows. Remote browsing and administration use the existing web interfaces. Runtime and visual parity still need verification.
