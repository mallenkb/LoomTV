# LoomTV desktop in Blood

This experimental client keeps its own library and runs alongside LoomTV Electron. Blood handles the interface, library, profiles, playback controls and server catalog. The macOS app uses Objective-C for system dialogs, libmpv and WebKit. It bundles Node, the existing LoomTV server, FFmpeg and FFprobe.

Home uses the Modern desktop layout. The banner shows the first title in Continue Watching. Switch to **Featured** under Settings → Appearance to rotate titles every eight seconds. You can also use the dots to pick a title. On macOS, reduced motion pauses rotation.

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

- Press Command-Shift-O to add a folder, Command-O to play a file, Command-R to rescan or Command-K to find a title or command. Use Ctrl on Windows and Linux. Background scans wait for playback to finish. In **Settings → Library**, choose Movies, TV Shows, Anime or Other folders. Older folders keep automatic detection. You can also add one Photos folder.
- Name episodes with a season and episode number such as `S01E03` or `1x03`. Place `Title-poster.jpg` or `Title.jpg` beside `Title.mkv`, or use a shared `poster` or `folder` image. Use `Title-backdrop.jpg`, `Title-fanart.jpg` or `Title-background.jpg` for the banner and Continue Watching. Use `Title-clearlogo.png` or `Title-logo.png` for a title logo. A shared `backdrop`, `fanart` or `background` image also works. Scans skip hidden files and symlinks inside a folder.
- Open a title to manage lists, edit metadata or choose artwork. **Find cast and episode details** uses Cinemeta by default. For series, you can also choose TVmaze. Search sends the title to the selected provider. Choose a match before saving it. **Save with cast photos** and **Download backdrop** fetch additional artwork on request. Local posters take priority over downloaded artwork. Search also matches genres, cast, directors and episode titles. The Anime page uses imported or matched title information.
- Use **Preview rename** or **Move to library folder** to inspect the proposed names for the video and matching subtitles, artwork and metadata. Confirm the move only after reviewing the list. The destination must support hard links on the same volume. LoomTV refuses existing destinations. A forced shutdown during a move can leave duplicate files. Check both folders before retrying.
- Pin a title from its More menu. The newest pin appears first. In Settings → Library → **Home layout and shortcuts**, choose which of six shelves to show, arrange them, adjust poster size and spacing, or remap seven keyboard shortcuts. Each profile keeps its own choices.
- Quick sync checks your library every three days by default. Turning it off leaves folder monitoring and manual scans available.
- In Settings, lock an adult profile with the device’s guardian PIN or create a child profile. Approve individual titles from an adult profile. Child profiles only show approved local videos. The PIN controls in-app access. Anyone with access to the files can still read them.
- Backups include profiles, paths and history in plain JSON. They exclude PINs, videos, metadata edits, skip markers and server data. Keep backups private. macOS stores the PIN in Keychain and supports resetting it through system authentication.
- Preferences live in the operating system’s state directory under `loomtv-blood`. On macOS this defaults to `~/.local/state/loomtv-blood`, unless `XDG_STATE_HOME` is set.

## Import from Electron

In an adult profile, open **Settings → Library → Advanced** and choose **Preview Electron backup**. Use a standalone SQLite database backup from an unprotected owner profile or a LoomTV adult profile JSON export. The importer reads the selected file locally. It refuses databases with active SQLite sidecar files.

A database backup can supply folders, favorites, watchlist entries, progress and title information. Choose which folders to scan, then select **Merge into this profile**. Existing entries take priority. Imported title details are shared by adult profiles. JSON profile exports can supply local progress. Their list IDs cannot be mapped to local videos. Both formats offer optional import of accent color, Home banner mode, autoplay, skip intervals and rewind on resume when present. Existing folder assignments stay intact. Standard exports omit pins, shelf layout and keyboard shortcuts. If history is off, LoomTV skips progress. The import leaves the source file unchanged.

## Playback and discovery

Press Space to pause, Left or Right to seek, F for full screen and Escape to stop. The default intervals are 10 seconds back and 15 seconds forward. Unpausing a video rewinds three seconds. Change these intervals or turn off rewind in **Settings → Playback**. The embedded Mac player hides controls after three seconds of inactivity. Move the pointer to bring them back. Select tracks, adjust timing, navigate chapters or set manual skip markers. The player can suggest intro, recap and credit ranges from chapters and local analysis. Save a suggestion to keep it. Profiles remember playback speed, subtitle size and detection preferences.

- **Preview** shows a still from a local video. Drag the preview slider and select **Jump here** to seek. The preview stays in memory.
- Under **Subtitles**, choose **Find files** to look for nearby subtitles matching the video. Review the language and file before loading it. **Add file** still opens the manual picker.
- **Live TV** opens local and HTTPS M3U playlists. Choose an XMLTV file or HTTPS feed for current and upcoming programs. Channel navigation follows your filtered order and wraps at either end. Use **Last watched** to return to the previous channel. Guide times use the local time zone when you load the guide. With history enabled, each profile remembers up to 100 recent station identifiers. Local playlist paths persist per profile. Remote playlists and program guides last for the session.
- **Discover** browses Cinemeta, Internet Archive films and compatible Stremio catalogs. Use the filters to narrow results. Select **Load posters** to fetch artwork for the page. You choose a provider before requesting streams. Only public root manifests persist. Configured URLs stay in memory. Playback and downloads require direct HTTPS video links. Torrents and streams requiring custom proxy headers are unsupported.
- **Photos** browses a selected folder. macOS uses Quick Look for previews.

## Server and sync

Start the local server and open the admin window to set up an owner and media folders on macOS. The server stores data under `~/Library/Application Support/LoomTV Blood/Server`. LAN sharing requires a separate start after setup. The server stops when the app exits.

Connect to a remote HTTPS server or open the local viewer. Sign in and choose an unlocked server profile. Sync the catalog to browse titles inside Blood, change favorites and watchlists, and mark titles watched. Link a local file to copy progress and favorite status in either direction. Review which copy you want to keep before syncing. Links expire with the session.

## Verification and limitations

Run the isolated checks from `apps/desktop-blood` after building with the bundled compiler.

```sh
export XDG_STATE_HOME="$(mktemp -d)" BLOOD_OFFLINE=1
out/blood-0.0.22/blood test src/*_tests.blood --engine native
node --test scripts/*.test.mjs scripts/workers/*.test.mjs
python3 -B -m unittest discover -s portable
```

The layout tests use synthetic text metrics and open no windows. They cannot verify playback, keyboard focus, real credentials or visual fidelity. Windows and Linux use external mpv and browser windows. The server viewer handles remote playback. **Check for updates** opens the project's releases page. Automatic installation and notarization are unavailable. Import covers the fields listed above and leaves other Electron preferences in place.
