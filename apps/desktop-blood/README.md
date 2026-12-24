# LoomTV desktop in Blood

This experimental macOS client runs alongside the Electron and GPUI apps. Its local library works without a server. It keeps its own folder list, favorites, volume and watch history.

## Build and open

Use an Apple Silicon Mac with macOS 15 or newer, Xcode Command Line Tools 16.3 or newer and Git. Local playback requires [mpv](https://mpv.io/installation/). If you use Homebrew, install it with `brew install mpv`.

From the repository root, run the following commands.

```sh
bash apps/desktop-blood/build.sh
open "apps/desktop-blood/out/LoomTV Blood.app"
```

With pnpm, use `pnpm desktop:blood:build` to build or `pnpm desktop:blood` to build and open the app.

The first build downloads Blood 0.0.22 into the app's ignored `out/` directory, checks the archive against a pinned SHA-256 digest and fetches the packages in `package.lock`. Set `BLOOD_BIN` to use an existing compiler. The build signs the app locally with an ad hoc signature. Distribution and notarization are separate steps.

## Use a local library

- Choose **Add folder** or press Command-Shift-O. LoomTV scans subfolders and recognizes episode names such as `S01E03` and `1x03`. It skips hidden entries and symbolic links inside the folder.
- For artwork, place `Title-poster.jpg` or `Title.jpg` next to `Title.mkv`. Each folder can also have a shared `poster` or `folder` image. JPEG, PNG and WebP files are supported.
- Choose **Rescan** or press Command-R after changing files. The client processes up to eight directories per UI update. Reading one large or slow directory can still pause the interface.
- Choose **Open file** or press Command-O to play a video directly. Reopening the file can resume playback. The History and My list pages show titles in the current library folders.
- Open a title to start playback or mark it watched. Video opens in a separate mpv window. Use LoomTV's playback bar to seek, change volume, cycle audio and subtitle tracks or load a subtitle file. Set `LOOMTV_MPV_PATH` to an absolute executable path if mpv is outside the standard Homebrew or application locations.

The local preferences file is `$XDG_STATE_HOME/loomtv-blood/preferences.json`, with `~/.local/state` as the default state directory. Removing a folder leaves its media files on disk.

## Connect to a server

Choose **Connect to server**. Enter an HTTPS origin or select **Use this Mac** while LoomTV Electron's server is running. For a custom Electron data location, set `LOOMTV_DATA_DIR` before starting this app.

The server's existing web viewer handles sign-in, profiles, remote browsing and streaming in a separate WebKit window. Closing the viewer ends its temporary session. The app remembers the last successful remote address. Local watch history and favorites do not sync with the server.

## Scope

Blood implements the desktop interface, library discovery, filename parsing, watch state and mpv commands. The Objective-C files in `native/` connect to macOS file panels, thumbnail decoding, mpv process I/O and WebKit. This client does not require Rust or Electron for local playback.

The client has no built-in media server, native remote catalog, metadata editor, file organizer, downloads or automatic folder monitoring. The existing desktop apps and their release pipeline are unchanged. Windows and Linux need platform implementations before they can build this client.
