# LoomTV Blood for Linux and Windows

These experimental x64 packages contain the Blood desktop app, a Python helper for native dialogs and background work, and the JavaScript server and skip detection code. Windows support in Blood 0.0.22 is experimental.

## Run an archive

Extract the entire archive. Start `LoomTV.exe` on Windows or `./LoomTV` on Linux. Keep `loom-host`, its `_internal` directory and `Contents` beside the app. The helper uses the app's private input and output pipes.

Install mpv, Node.js 26 and FFmpeg with FFprobe on the system path. Set `LOOMTV_MPV_PATH` to an absolute executable path if mpv is elsewhere. Video plays in a separate mpv window. LoomTV sends controls and receives progress through a private connection.

On Linux, use a graphical session with Wayland or X11, a Vulkan driver, Fontconfig, FreeType, HarfBuzz and an unlocked Secret Service keyring for PIN storage. Windows needs Direct3D 12 and uses Credential Manager. Neither platform needs a separate Python installation to run the packaged helper.

## Build on the target OS

Use a native x64 environment, Python 3.12 with Tk, Node.js 26, pnpm 12.10.1 and Git. The build fetches the official Blood 0.0.22 archive for the host platform and verifies its SHA-256 checksum. Linux also bundles a verified wgpu-native 29.0.1.1 library. The archive does not bundle Node, mpv or FFmpeg.

### Linux

On Ubuntu 24.04, run these commands from the repository root.

```sh
sudo apt-get install clang-19 pkg-config python3-tk python3-venv libwayland-dev libxcb1-dev \
  libxcb-randr0-dev libxkbcommon-dev libfreetype-dev libharfbuzz-dev libfontconfig-dev
pnpm install --filter loom-media-server-headless... --frozen-lockfile --ignore-scripts
cd apps/desktop-blood
python3 -m venv out/venv
out/venv/bin/python -m pip install --only-binary=:all: -r portable/requirements.txt
BLOOD_CC=clang-19 out/venv/bin/python portable/build.py
```

The result is `out/LoomTV-Blood-linux-x64.tar.gz`. Build on the oldest Linux distribution you plan to support because the app and helper depend on the build system's C library.

### Windows

Install Visual Studio Build Tools with the C++ desktop workload, the Windows SDK and LLVM 19 or newer. Put `clang.exe` and `lld-link.exe` on the path. Use an x64 Developer PowerShell from the repository root.

```powershell
pnpm install --filter loom-media-server-headless... --frozen-lockfile --ignore-scripts
Set-Location apps/desktop-blood
py -3.12 -m venv out/venv
.\out\venv\Scripts\python.exe -m pip install --only-binary=:all: -r portable/requirements.txt
.\out\venv\Scripts\python.exe portable/build.py
```

The result is `out/LoomTV-Blood-windows-x64.zip`. PyInstaller must use console mode for binary input and output. LoomTV starts the helper without a visible console.

## Manual CI build

Run **Package Blood desktop** in GitHub Actions to build unsigned archives on both operating systems. The workflow stores the archives for seven days. It does not launch the app, run tests or publish a release.

## Server sessions

Choose **Start locally**, then **Sync profile** to set up the owner. The desktop offers to scan a selected movie folder. Server files live under `LoomTV Blood/Server` in the local app data directory on Windows or the XDG data directory on Linux.

The browser handles administration and playback in a separate session. Compare the local certificate fingerprint with **Connection details** before trusting a certificate. Selecting a server title opens the viewer, where you select the title again. Disconnecting the desktop session leaves the browser signed in. Sign out there separately on shared machines.
