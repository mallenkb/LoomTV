# LoomTV desktop in Blood

This experimental client keeps its own library and runs alongside LoomTV Electron. Blood handles the interface, library, profiles, playback controls and server catalog. The macOS app uses Objective-C for system dialogs, libmpv and WebKit. It bundles Node, the existing LoomTV server, FFmpeg and FFprobe.

## Build for Apple Silicon

Use macOS 15 or newer, Xcode Command Line Tools 16.3 or newer, Git, standalone arm64 Node.js 26 and the workspace version of pnpm. The packaging script checks that Node only links to system libraries.

From the repository root, run these commands.

```sh
corepack pnpm install --frozen-lockfile
bash apps/desktop-blood/build.sh --archive
```

The build checks the Blood 0.0.22 compiler archive, fetches locked dependencies and verifies the app’s ad hoc signature. Set `BLOOD_BIN` to use an existing compiler. The app appears in `apps/desktop-blood/out/LoomTV Blood.app`. The optional `--archive` flag also creates a ZIP and SHA-256 checksum. Use `pnpm desktop:blood:build` to build just the app or `pnpm desktop:blood` to build and launch it.

See the [Windows and Linux instructions](portable/README.md) for experimental x64 builds. The manual **Package Blood desktop** workflow creates build artifacts for all three targets. It does not publish a release.

## Local library and profiles

- Press Command-Shift-O to add a folder, Command-O to play a file, Command-R to rescan or Command-K to find a title or command. Use Ctrl on Windows and Linux. Background scans wait for playback to finish.
- Name episodes with a season and episode number such as `S01E03` or `1x03`. Place `Title-poster.jpg` or `Title.jpg` beside `Title.mkv`, or use a shared `poster` or `folder` image. Scans skip hidden files and symlinks inside a folder.
- Open a title to manage lists, edit metadata, choose artwork or organize the video. Moving a video leaves separate subtitles and artwork in place. Cinemeta lookup sends the approved title to the provider.
- In Settings, lock an adult profile with the device’s guardian PIN or create a child profile. Approve individual titles from an adult profile. Child profiles only show approved local videos. The PIN controls in-app access. Anyone with access to the files can still read them.
- Backups include profiles, paths and history in plain JSON. They exclude PINs, videos, metadata edits, skip markers and server data. Keep backups private. macOS stores the PIN in Keychain and supports resetting it through system authentication.
- Preferences live in the operating system’s state directory under `loomtv-blood`. On macOS this defaults to `~/.local/state/loomtv-blood`, unless `XDG_STATE_HOME` is set.

## Playback and discovery

Press Space to pause, Left or Right to seek, F for full screen and Escape to stop. Select tracks, adjust timing, navigate chapters or set manual skip markers. The player can suggest intro, recap and credit ranges from chapters and local analysis. Save a suggestion to keep it. Profiles remember playback speed, subtitle size and detection preferences.

- **Live TV** opens local and HTTPS M3U playlists. Choose an XMLTV file or HTTPS feed for current and upcoming programs. Local playlist paths persist per profile. Remote playlists and program guides last for the session.
- **Discover** browses Cinemeta, Internet Archive films and compatible Stremio catalogs. You choose a provider before requesting streams. Only public root manifests persist. Configured URLs stay in memory. Playback and downloads require direct HTTPS video links. Torrents and streams requiring custom proxy headers are unsupported.
- **Photos** browses a selected folder. macOS uses Quick Look for previews.

## Server and sync

Start the local server and open the admin window to set up an owner and media folders on macOS. The server stores data under `~/Library/Application Support/LoomTV Blood/Server`. LAN sharing requires a separate start after setup. The server stops when the app exits.

Connect to a remote HTTPS server or open the local viewer. Sign in and choose an unlocked server profile. Sync the catalog to browse titles inside Blood, change favorites and watchlists, and mark titles watched. Link a local file to copy progress and favorite status in either direction. Review which copy you want to keep before syncing. Links expire with the session.

## Verification and limitations

Run the isolated checks from `apps/desktop-blood` after building with the bundled compiler.

```sh
export XDG_STATE_HOME="$(mktemp -d)" BLOOD_OFFLINE=1
out/blood-0.0.22/blood test src/*_tests.blood --engine native
node --test scripts/detection.test.mjs scripts/server-sync.test.mjs
python3 -B portable/test_host.py
```

The layout tests use synthetic text metrics and open no windows. They cannot verify playback, keyboard focus, real credentials or visual fidelity. Windows and Linux use external mpv and browser windows. The server viewer handles remote playback. **Check for updates** opens the project's releases page. Automatic installation, notarization and migration from Electron are unavailable.
