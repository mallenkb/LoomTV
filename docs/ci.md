# LoomTV CI

In GitHub Actions choose **Validate → Run workflow** and select **desktop**, **mobile** or **all**. To run desktop validation from the CLI after the workflow lands, use `gh workflow run validate.yml --ref main -f scope=desktop`. The desktop run includes the scanner, both desktop test shards and packaging for all three operating systems. The mobile run checks Android and iOS. Manual runs report a separate summary so they cannot satisfy the PR gate.

## Pull requests

Draft PRs get early feedback. Marking one ready triggers a fresh run. The **Fast feedback** job checks the affected source. **Full validation** waits for the entire workspace suite and all applicable native builds, audits and package checks. A failure, cancellation or unexpected skip blocks that check. The main push still builds the desktop packages for the existing release workflow. A desktop-only change does not start Gradle or Xcode mobile builds.

Changes to shared configuration, the LAN protocol or unknown paths expand coverage. If Git cannot compare the base, or the lockfile graph cannot be resolved, the workflow runs all checks. Update `scripts/ci-scope.cjs` and its tests when workspace dependencies change.

## Reproducing a desktop test failure

Use the shard number and run ID from the log. After installing dependencies and FFmpeg, run:

```sh
pnpm --filter loom-media-server-desktop run pretest
pnpm --filter @loom-media-server/stremio-adapter build
node scripts/run-desktop-tests.cjs --shard 1/2 --seed 123456 --concurrency 4
```

Each file runs in an isolated process. The seed controls file order. The runner discovers new files on every run. To refresh the baseline from a complete passing run, use `node scripts/run-desktop-tests.cjs --write-timings scripts/desktop-test-timings.json`. Review changes before committing. The initial timings were recorded on macOS arm64.

## Timing reports

**CI performance trends** runs on weekdays and on demand. It compares the latest five observations with the preceding 10 to 20. A median increase above 30% and at least 15 seconds adds a warning. Queue time is reported separately. The report excludes reruns and cancelled runs. A slowdown does not override the outcome of a correctness check.

The existing native archive cache rechecks hashes before use. Gradle and CocoaPods caches contain downloads. Native projects are regenerated and compiled. The cached Cargo audit executable reads the current advisory database on every run.
