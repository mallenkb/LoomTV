# Loom GPUI desktop client

Loom GPUI is a development build of the native Loom desktop app. GPUI handles the catalog, account and profile chooser, local player, and the workflows listed in the [feature comparison](PARITY.md). The app uses Loom Media Server's viewer for authorization and playback fallback. Server administration uses the shared web interface.

## Run from source

Install a Node.js version supported by the [workspace](../../package.json), Corepack, and a current stable Rust toolchain. Platform prerequisites are listed below.

- macOS requires Xcode and its command-line tools.
- Linux requires an X11 session, `pkg-config`, and the development headers for GTK 3, WebKitGTK 4.1 and OpenSSL.
- Windows uses the Rust MSVC toolchain, Visual Studio C++ Build Tools and WebView2 Runtime. The Windows build and launch are unverified.

```sh
corepack pnpm install
corepack pnpm desktop:gpui
```

The first Cargo build downloads and compiles the locked Rust dependencies. For native playback, use VLC 3 of the same architecture as the GPUI executable. On macOS the app looks for the workspace runtime or VLC in `/Applications`. On Linux use your distribution's LibVLC 3 runtime and plug-ins. On Windows install VLC. Set `LOOMTV_LIBVLC_PATH` to an absolute library or directory path for a different installation. On macOS, the player can also use a compatible libmpv if VLC fails. `LOOMTV_LIBMPV_PATH` accepts an absolute library path.

For media probing and transcoding, make FFmpeg and ffprobe available to the server. Put them on its `PATH` or set `FFMPEG_PATH` and `FFPROBE_PATH`.

The native player accepts direct files and Loom's FFmpeg HLS remux and transcode plans. During HLS playback, seeking starts a new server session at the requested position. The hosted viewer opens if the native engines cannot handle the source or the server supplies an unsupported playlist.

## Connect to Electron’s library

Start the Electron app or leave its library server running in the tray, then open Loom GPUI. GPUI connects to Electron’s existing HTTPS endpoint, using its local certificate identity. Sign in to that server and select the existing profile. The catalog, watch history, saved lists and file organization records belong to that library. GPUI stores client preferences and offline copies separately.

An Electron build from this checkout accepts `--library-service` to serve an existing library without opening a window. Launch Electron normally to open its desktop interface. After the service starts, choose **Connect to Electron** in any GPUI window already showing the connection screen.

On macOS the sign-in window and native playback verify the public certificate for that local server address and port. On Windows and Linux, native requests also verify that certificate, while the sign-in window requires a certificate trusted by the system and valid for the server hostname.

In a title's details, choose **Update Metadata** to edit its fields or look up a match on Cinemeta. Library managers on an unlocked adult profile can use Cinemeta artwork or choose a JPEG or PNG poster or background from their device. The connected server stores the changes for everyone with access to the title.

If Electron’s library server is offline, **Connect to Electron** retries the connection. GPUI only opens a client connection. Electron controls the lifetime and storage of the library. With a custom Electron data directory, supply the same `LOOMTV_DATA_DIR` to the GPUI launcher so it can find the public endpoint descriptor.

To use another server explicitly, open **Settings → Network → Server connection**, enter its origin, and choose **Connect to address**. Remote servers require HTTPS with a certificate trusted by the operating system. Choose **Connect to Electron** to return to the live desktop library.

Set `LOOM_GPUI_SERVER` to override the saved address at startup.

```sh
LOOM_GPUI_SERVER=https://loom.example.net corepack pnpm desktop:gpui
```

In PowerShell:

```powershell
$env:LOOM_GPUI_SERVER = 'https://loom.example.net'
corepack pnpm desktop:gpui
```

## Downloads and local media

During native playback, choose **Online subtitles** to search OpenSubtitles v3. Matched catalog movies and episodes can fill in the IMDb ID automatically. For other files, enter the movie's IMDb ID or the series IMDb ID followed by season and episode, such as `tt0944947:1:1`. Filter by language or release and select a result to load it. The downloaded captions stay available for that playback session. **Add subtitles** opens a subtitle file already on your computer.

Select **Save offline copy** in a title's details. **Downloads** shows transfer progress, saved copies and server leases for the current profile. A saved copy requires the same unlocked profile, access to the title, and a verified lease that has not expired. Sign in and verify leases while connected before relying on offline playback in that session. **Revoke lease** blocks playback once the client knows about the revocation. **Remove copy** deletes the saved bytes. The hosted viewer's download control exports a file separately.

The owner can open **Discover**, **Live TV**, and **Other media** from an adult profile. With the same active profile in the updated Electron app, GPUI can display its saved add-ons, Live TV sources, channels and guide. Open Electron to play from those sources or edit them. For sources you add in GPUI, Live TV accepts M3U playlists and optional XMLTV guides from a selected local file or a public HTTPS provider. Open **Guide** on a channel to browse its upcoming broadcasts. Discover saves add-on settings through the system credential vault when available and keeps them for the current session otherwise.

Add folders in **Other media** for JPEG, PNG or WebP photos, music, audiobooks, EPUB and PDF books, or CBZ and PDF comics. The EPUB reader shows chapter text, headings and supported embedded images. CBZ pages support JPEG, PNG, WebP and GIF. Source builds use Poppler's `pdfinfo` and `pdftoppm` for PDFs. The macOS bundle includes a Quartz PDF helper. Shelf folders and reading positions stay on this device for the active account and profile.

## Desktop settings

Open the profile menu at the bottom of the navigation rail and choose **Settings**. The Library tab contains folders, downloads and file organization. The Network tab contains server connections, sharing and advanced server administration. The About tab shows the connected server and version.

## Organize and restore files

Open **Settings → Library → File organization** while connected to the live local desktop server. Sign in with the owner account and unlock its Owner profile. **Review renames** shows the same naming proposals and companion files as Electron. Select the changes you want and confirm **Rename**. **Rename history** opens an existing batch for review and undo. **Original file names** shows recorded import locations and lets you restore an eligible import. Both clients use the same rename executor, import inventory and history.

File changes wait for playback, scans and cleanup to finish. The server rechecks the selected changes before it writes. GPUI shows the first 120 proposals and supports older record pages. Use Electron for records exceeding the review limits or imports with files in cleanup storage.

## Build a macOS app bundle

```sh
corepack pnpm desktop:gpui:bundle
```

The command builds an ad-hoc-signed development app at `apps/desktop-gpui/target/bundle/Loom GPUI.app` with bundle ID `com.mallenkb.loommediaserver.gpui`. It includes the GPUI executable, the Node runtime for client-side media tools, native playback libraries and a PDF reader.

The bundle connects to Electron’s existing library when no address is saved or configured. To set its default server address when building, use the following command.

```sh
LOOM_GPUI_SERVER=https://loom.example.net corepack pnpm desktop:gpui:bundle
```
