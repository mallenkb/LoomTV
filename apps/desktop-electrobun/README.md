# Loom Electrobun Chrome for macOS

Loom Electrobun Chrome runs the existing Loom React interface in a native WebKit window. Bun runs the desktop commands, local server and SQLite catalog. LibVLC and libmpv draw video in an AppKit view beneath the playback controls. The Mac build bundles FFmpeg, FFprobe, the Rust scanner and the native players.

The app uses its own bundle identifier and stores its library in `~/Library/Application Support/Loom Electrobun Chrome`. It can run alongside the Electron edition. The repository still uses pnpm to install workspace dependencies.

## Build and test on Apple Silicon

Use the repository's Node and pnpm versions, Bun, Cargo and the Xcode command line tools. Run these commands from the worktree root.

```sh
corepack pnpm install --frozen-lockfile
cd apps/desktop-electrobun
bun run build:mac
bun run typecheck
bun run test:packaged
```

The build fetches Loom's pinned media runtimes, builds the scanner and playback bridge, and packages the app. The first build needs network access. `out/Loom Electrobun Chrome.app` is the standalone app. Drag the app into Applications from `out/Loom Electrobun Chrome-arm64.dmg`. The build ad hoc signs the finished app and verifies its signature and disk image. The release has no Developer ID notarization or production update feed. When launched from a temporary folder, the Electrobun launcher logged a warning that it could not register its installer. The app still opened and passed the packaged checks.

The packaged test copies the app outside the checkout and runs it with a temporary profile and a generated movie. It checks the hidden native window, WebKit rendering, the desktop bridge, owner setup, catalog refresh, photos, both native players, subtitle selection, persistence across a restart, and the movie and settings screens. Tests never enter fullscreen. Visual comparison on a physical display, operating-system dialogs, multi-device pairing and Windows and Linux builds require separate verification.

