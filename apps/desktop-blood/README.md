# LoomTV desktop in Blood

This experimental client keeps its own library and runs alongside LoomTV Electron. Blood handles the interface, library, profiles, playback controls and server catalog. The macOS app uses Objective-C for system dialogs, libmpv and WebKit. It bundles Node, the existing LoomTV server, FFmpeg and FFprobe.

Home starts in the Modern layout. Switch to **Classic** in **Settings → Appearance** for a labeled sidebar, a search bar above your shelves and a choice of light or dark surfaces. Modern stays dark. You can also change the loading animation, rating badges and cast card layout. The Modern banner shows the first title in Continue Watching. Switch to **Featured** under Settings → Appearance to rotate titles every eight seconds. You can also use the dots to pick a title. On macOS, reduced motion pauses rotation.

## Build for Apple Silicon

Use macOS 15 or newer, Xcode Command Line Tools 16.3 or newer, Git, standalone arm64 Node.js 26 and the workspace version of pnpm. The packaging script checks that Node only links to system libraries.

From the repository root, run these commands.

```sh
corepack pnpm install --frozen-lockfile
bash apps/desktop-blood/build.sh --archive
```

The build checks the Blood 0.0.22 compiler archive, fetches locked dependencies and verifies the app’s ad hoc signature. Set `BLOOD_BIN` to use an existing compiler. The app appears in `apps/desktop-blood/out/LoomTV Blood.app`. The optional `--archive` flag also creates a ZIP and SHA-256 checksum. Use `pnpm desktop:blood:build` to build just the app or `pnpm desktop:blood` to build and launch it.

See the [Windows and Linux instructions](portable/README.md) for experimental x64 builds. The manual **Package Blood desktop** workflow creates build artifacts for all three targets. It does not publish a release.

### Prepare a signed macOS release

Local builds offer **View releases**. Distribution builds use [Sparkle](https://sparkle-project.org/documentation/) when you select **Check for updates**. The app disables automatic checks.

Use a release Mac with a Developer ID Application certificate, a saved notarytool profile and a [Sparkle signing key](https://sparkle-project.org/documentation/publishing/) in Keychain. Set these environment variables for the distribution command.

| Variable | Value |
| --- | --- |
| `LOOMTV_SIGN_IDENTITY` | Developer ID Application signing identity |
| `LOOMTV_NOTARY_PROFILE` | Keychain profile for notarytool |
| `LOOMTV_SPARKLE_ACCOUNT` | Keychain account for the update signing key |
| `LOOMTV_SPARKLE_PUBLIC_KEY` | Corresponding public EdDSA key in base64 |
| `LOOMTV_BLOOD_VERSION` | Three-part version, for example `1.0.0` |
| `LOOMTV_BLOOD_PREVIOUS_BUILD` | Last published build number, or `1` for the first distribution |
| `LOOMTV_BLOOD_BUILD` | Higher positive integer, up to nine digits |

Run `bash build.sh --distribution` in this directory only when authorized to submit the app to Apple. The script signs the app, submits it for notarization, staples the ticket and checks Gatekeeper. It verifies the version, download URL, size and update signature before saving the ZIP, checksum and appcast to `out/release-<build>`. The private key stays in Keychain. The script stops before publication.

For an approved release, upload the versioned ZIP and checksum to the GitHub release tagged `blood-updates`. Keep earlier archives available. Verify the download before replacing `appcast.xml` and test the update from the last distributed version.

## Connect the existing desktop library

In an adult profile, open **Settings → Library → New library → Use desktop library**. Blood reads the existing LoomTV catalog on this computer, including matched movies, series, episode files and cached artwork. It uses the same `LOOMTV_DATA_DIR` override as Electron. Otherwise, on macOS, it reads `~/Library/Application Support/LoomTV/loomtv-canonical.sqlite`. The desktop owner profile must be an adult without a PIN. For a protected profile, use an export instead.

The database connection is read-only. On first connection, Blood copies favorites, the watchlist and any progress allowed by your history setting into its own profile. A fresh profile also copies available appearance, layout and playback settings from the desktop owner. In an existing profile, use **Settings → Library → Advanced → Preview connected desktop settings** to review and import them. Later changes to those choices stay in Blood. Reopening Blood or refreshing the library reads the latest catalog without replacing those choices.

Use **Settings → Library → Advanced** to refresh or disconnect. Disconnecting removes the connected catalog and keeps local lists, progress and edits. Restored backups require a new connection. Manage the original files in the desktop app that owns the database. A connected library does not start a recursive scan of those folders.

## Local library and profiles

- Press Command-F to search your library. Filter by Movies, Series or Anime. Use the arrow keys to navigate posters, Return to open a result and Escape to close search. You can search for people, genres, filenames and individual episodes.
- Press Command-Shift-O to add a folder, Command-O to play a file, Command-R to rescan or Command-K to find a title or command. Use Ctrl on Windows and Linux. Background scans wait for playback to finish. In **Settings → Library**, choose Movies, TV Shows, Anime or Other folders. Older folders keep automatic detection. You can also add one Photos folder.
- Name episodes with a season and episode number such as `S01E03` or `1x03`. Place `Title-poster.jpg` or `Title.jpg` beside `Title.mkv`, or use a shared `poster` or `folder` image. Use `Title-backdrop.jpg`, `Title-fanart.jpg` or `Title-background.jpg` for the banner and Continue Watching. Use `Title-clearlogo.png` or `Title-logo.png` for a title logo. A shared `backdrop`, `fanart` or `background` image also works. Scans skip hidden files and symlinks inside a folder.
- Open a title to manage lists, edit metadata or choose artwork. Select **•••** beside **Update Metadata** to change the description, poster, background or logo individually. **Fix Match** uses Cinemeta by default. TVmaze works for series without a key. Add TMDB, TheTVDB or OMDb credentials under **Settings → Metadata keys** to choose another provider. TheTVDB is available for series. Search sends the title to the selected provider. Choose a match before saving it. **Save with cast photos** and **Download backdrop** fetch additional artwork on request. Local posters take priority over downloaded artwork. Search also matches genres, cast, directors and episode titles. The Anime page uses imported or matched title information.
- **Settings → Library → Library health** lists unmatched titles, missing episodes, shows split across folders, videos without subtitles and files skipped during renaming. Information about missing episodes depends on available schedules.
- Choose **Review renames** to inspect the proposed changes to videos and matching sidecars. You can approve individual changes and undo a batch from **Rename history**. Automatic renaming and cleanup are off by default. Automatic cleanup archives old `Thumbs.db` and `desktop.ini` files. Use **Cleanup history** to restore archived files.
- Pin a title from its More menu. The newest pin appears first. In Settings → Library → **Home layout and shortcuts**, choose which of six shelves to show, arrange them, adjust poster size and spacing, or remap seven keyboard shortcuts. Each profile keeps its own choices. Under **Sidebar**, hide or reorder supported destinations. **Reset sidebar** restores their default order and visibility.
- Quick sync checks your library every three days by default. Turning it off leaves folder monitoring and manual scans available.
- In Settings, lock an adult profile with the device’s guardian PIN or create a child profile. Approve individual titles from an adult profile. Child profiles only show approved local videos. The PIN controls in-app access. Anyone with access to the files can still read them.
- Backups include profiles, paths and history in plain JSON. They exclude PINs, videos, metadata edits, skip markers and server data. Keep backups private. macOS stores the PIN in Keychain and supports resetting it through system authentication.
- Preferences live in the operating system’s state directory under `loomtv-blood`. On macOS this defaults to `~/.local/state/loomtv-blood`, unless `XDG_STATE_HOME` is set.

## Provider keys

Blood can generate thumbnails from local videos without contacting a metadata service. To fetch missing artwork, ratings, cast and episode information after a scan, turn on **Get details automatically** in **Settings → Metadata keys**. This sends titles, release years and IDs to providers. The option starts off. Locked matches and titles from the read-only desktop connection keep their original details.

In **Settings → Metadata keys**, add or replace a key for each service you use. Blood stores keys in macOS Keychain, Windows Credential Manager or Linux Secret Service. Keys are shared across adult profiles on the computer. They stay out of library imports and backups. A saved key has not necessarily been accepted by the service.

Blood also reads a local plain-text `.env` file from `~/.local/state/loomtv-blood/.env` on macOS and Linux, or `%LOCALAPPDATA%\loomtv-blood\.env` on Windows. An absolute `XDG_STATE_HOME` overrides the state directory. Use one `NAME=value` per line with `TMDB_API_KEY`, `TVDB_API_KEY`, `OMDB_API_KEY`, `FANART_API_KEY` or `MDBLIST_API_KEY`. Restrict access to your account. On macOS and Linux, Blood ignores files owned by another account or accessible to the group or others. Use mode `600`. File entries take precedence over the system credential store. Change them in the file. Blood reads the selected key for each request and leaves the file out of app backups.

- TMDB accepts an API key or a read token. OMDb accepts an API key. TheTVDB uses a project API key.
- On a matched title, use **Fanart.tv** to fill missing artwork using a TMDB movie ID or a TVDB series ID. **MDBList ratings** looks up Rotten Tomatoes and Metacritic scores by IMDb ID. Confirm the provider before sharing an ID.

## Import from Electron

In an adult profile, open **Settings → Library → Advanced** and choose **Preview Electron backup**. Use a standalone SQLite database backup from an unprotected owner profile or a LoomTV adult profile JSON export. The importer reads the selected file locally. It refuses databases with active SQLite sidecar files.

A database backup can supply folders, favorites, watchlist entries, progress and title information, including cast and episode metadata. Choose which folders to scan, then select **Merge into this profile**. Existing entries take priority. Imported title details are shared by adult profiles. JSON profile exports can supply local progress. Their list IDs cannot be mapped to local videos. When present, you can import the theme, accent, Home layout, banner mode, rating badges, loading animation and player controls. Playback preferences include autoplay, skip intervals, rewind on resume and default audio and subtitle tracks. Existing folder assignments stay intact. Standard exports omit pins, shelf layout and keyboard shortcuts. A connected desktop or an export that includes layout data can restore matching pins, row order, visibility, grid spacing, poster size, sidebar choices and compatible player shortcuts. Blood skips unmatched pins and invalid shortcuts. If history is off, LoomTV skips progress. The import leaves the source file unchanged.

If a database backup contains HTTPS playlists, choose **Import Live TV separately** to save and refresh them. The normal preview shows a count. Importing the library alone leaves playlist addresses untouched.

## Playback and discovery

Choose **Pill** or **Classic** in **Settings → Appearance**. Each profile remembers its control style. The embedded macOS player supports HTTPS HLS playlists with explicit `.m3u8` URLs. For Live TV links without a recognizable extension, Blood checks the response type and up to 256 KiB of the stream before choosing a format. The check refuses redirects.

Press Space to pause, Left or Right to seek, F for full screen and Escape to stop. The default intervals are 10 seconds back and 15 seconds forward. Unpausing a video rewinds three seconds. Change these intervals or turn off rewind in **Settings → Playback**. The embedded Mac player fades its controls after three seconds of inactivity. Move the pointer to bring them back. Double-click the video to toggle full screen. Escape leaves full screen before closing playback. Choose an audio or subtitle track to remember that preference for later videos. Select tracks, adjust timing, navigate chapters or set manual skip markers. The player can suggest intro, recap and credit ranges from chapters and local analysis. Save a suggestion to keep it. Profiles remember playback speed, subtitle size and detection preferences.

On macOS, **Fit window to video** resizes the window once when playback starts. **Keep display awake** can pause playback after a set time. The default keeps the display awake throughout playback. Pausing lets the display sleep.

Under **Settings → Playback**, choose **Scan now** to analyze eligible videos in folders you added to Blood. Automatic analysis of new media is off by default. Videos available only through the connected desktop database are excluded. Expand **Advanced skipping** to set minimum and maximum segment lengths, choose when skip buttons appear, exclude files or folders, and adjust scanning for specials and first episodes. Exclusions keep saved manual markers intact.

- **Use SkipDB** is off by default. Enable it to fill gaps in local intro, recap, outro and preview markers. For eligible matched videos, the request includes the IMDb ID, runtime and any season and episode numbers. File paths and video stay on the device.
- In **Manual markers**, select a local file to review detected ranges. Preview, edit, reject or approve a suggestion. Previews stop at the end of the selected range and leave watch history untouched. Enter seconds with up to three decimal places, such as `12.375`. Leave the end blank to continue through the end of the video.
- You can choose chapter-only or provider-only detection for one season, pause or cancel a scan, or rebuild automatic markers without deleting manual edits.

- Open a series to browse its seasons, resume an episode or mark a season watched. The episode list shows progress and cached stills when available.
- The player has separate Audio and Video tabs. Audio offers dialogue emphasis, volume normalization, tracks and sync adjustments. Video includes track selection, aspect ratio, crop, rotation, speed, a display sleep timer and playback information. Use the episode or channel list to change what is playing.
- Hover over the timeline to preview a frame from a local video. The preview stays in memory. Drag the timeline to scrub and release to seek to the selected time. The subtitle sync control adjusts timing in 250 ms steps. Reset returns the delay to zero.
- Under **Subtitles**, choose **Find local files** to look for nearby subtitles matching the video. Review the language and file before loading it. **Add subtitle file** opens the manual picker. For online subtitles, open the player’s **Open Subtitles** tab and choose **Search OpenSubtitles**. The request sends an IMDb ID and, for episodes, season and episode numbers to OpenSubtitles v3 through Stremio. Select a result to download it. The next download removes temporary subtitle files older than 24 hours.
- Select a **Secondary subtitle** to display another language alongside the primary track. In **Appearance**, choose Outline, Soft box or Solid box. Set the size and position, then open **More options** to adjust colors, box opacity and height. Adult profiles save these choices separately.
- To align an external text subtitle with a local video, open **Subtitles → Appearance → More options**. The **Auto-sync** button names the reference. Blood prefers embedded dialogue, then another nearby subtitle track, then the first ten minutes of audio. It analyzes timing locally and applies an offset only when the match is consistent. The source files stay unchanged. You can still adjust timing manually.
- **Settings → Live TV** lets you add, refresh, reorder and remove named M3U sources with optional XMLTV guides. Use a local file or an HTTPS address. The sidebar lists each source. Channel navigation follows the filtered order. With history enabled, each profile remembers up to 100 recent station identifiers. Favorites and history belong to the selected source, so stations with the same identifier on different playlists stay separate.
- **Discover** browses movie and series catalogs, Internet Archive films and compatible Stremio add-ons. Posters from trusted sources load automatically. You choose a provider before requesting streams. Direct playback and downloads use HTTPS video links. Streams that require custom proxy headers are unsupported.
- On macOS, adult profiles can use an installed Stremio Service with the embedded player for supported torrents. Select **Review torrent** and read the notice. **Use Stremio Service and choose a file** starts peer discovery, which can reveal your IP address and upload data to peers. Continue only with permission to share the video. Select a video and choose **Play**. Blood asks again for each selection. It ignores provider-supplied trackers and never installs a service.
- The system credential store keeps remote Live TV addresses and configured add-on links. Blood excludes those credentials from profile backups. If you move to another computer, add the private links again.
- **Photos** browses a selected folder. macOS uses Quick Look for previews.

## Server and sync

Start the local server and open the admin window to set up an owner and media folders on macOS. The server stores data under `~/Library/Application Support/LoomTV Blood/Server`. LAN sharing requires a separate start after setup. The server stops when the app exits.

Connect to a remote HTTPS server or open the local viewer. Sign in and choose an unlocked server profile. Sync the catalog to browse titles inside Blood, change favorites and watchlists, and mark titles watched. Link a local file to copy progress and favorite status in either direction. Review which copy you want to keep before syncing. Links expire with the session. Shared catalog sessions are read-only. If you change the server profile, sync again before updating lists or progress.

Choose **Auto sync** on a linked title to sync favorites and, when history is enabled, playback progress during this session. Blood checks for changes about once a minute and waits for playback to finish. If both copies change, sync pauses. Choose **Use server** or **Send local** to resolve the conflict. A simultaneous edit can still happen between the final check and a write. Select **Stop auto sync** to return to manual transfers.

## Verification and limitations

Run the isolated checks from `apps/desktop-blood` after building with the bundled compiler.

```sh
export XDG_STATE_HOME="$(mktemp -d)" BLOOD_OFFLINE=1
out/blood-0.0.22/blood test src/*_tests.blood --engine native
node --test scripts/*.test.mjs scripts/workers/*.test.mjs
python3 -B -m unittest discover -s portable
# On macOS after building the app
bash tests/playback-mac.sh
bash tests/update-mac.sh
node --test tests/verify-update.test.mjs
```

The macOS playback check decodes generated video and loopback HTTPS HLS with the bundled libmpv. It renders offscreen with audio output disabled.

The layout and interaction tests use synthetic text metrics and input events. They open no windows. They cannot verify playback, system keyboard focus, real credentials or visual fidelity. Windows and Linux use external mpv and browser windows. The server viewer handles remote playback. The offline update checks verify the staged framework and a synthetic signed feed. A real upgrade requires two distributed builds. Import covers the fields listed above and leaves other Electron preferences in place.
