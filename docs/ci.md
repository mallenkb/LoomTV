# LoomTV CI

In GitHub Actions choose **Validate → Run workflow** and select **desktop**, **mobile** or **all**. To run desktop validation from the CLI after the workflow lands, use `gh workflow run validate.yml --ref main -f scope=desktop`. The desktop run includes the scanner, both desktop test shards and packaging for all three operating systems. The mobile run checks Android and iOS. Manual runs report a separate summary so they cannot satisfy the PR gate.

## Pull requests

Draft PRs get early feedback. Marking one ready triggers a fresh run. The **Fast feedback** job checks the affected source. **Full validation** waits for the entire workspace suite and all applicable native builds, audits and package checks. A failure, cancellation or unexpected skip blocks that check. A desktop-only change does not start Gradle or Xcode mobile builds.

`CHANGELOG.md`, `README.md` and files under `docs/` add no builds of their own. A PR that changes only those files still runs the workspace and desktop test suites.

Changes to shared configuration, the LAN protocol or unknown paths expand coverage. If Git cannot compare the base, or the lockfile graph cannot be resolved, the workflow runs all checks. Update `scripts/ci-scope.cjs` and its tests when workspace dependencies change.

Renderer-only drafts compile the renderer and run desktop lint, type checks and performance budgets. Main process and preload changes compile both entry points and run desktop test shards. Native changes run the shards too. Changes to the scanner or its toolchain also run the Rust suite and advisory audit. Shared or unrecognized desktop files expand coverage. Ready PRs still run all workspace tests and package affected desktop changes on Linux, Windows and macOS.

Packaging starts as soon as scope selection finishes. The supply-chain audit runs independently and must pass before merge. For a side-by-side benchmark, select **Compare desktop packaging on macOS 15 and 26** when dispatching a desktop or all-platform run. This adds a fourth package job on macOS 15. Compare its queue and execution times with the normal macOS job for the same commit. The extra job runs the same package and runtime checks and must also pass. Main and release builds keep their normal runner matrix.

## Pushes to main

A merge to `main` reuses jobs that its pull request already passed. `scripts/ci-reuse.cjs` finds the passing PR run for the merged head, reads the commit that run tested and compares its Git tree with `main`. The trees must be identical. **Fast feedback** and the supply-chain audit always run. So does any required job the PR skipped, such as desktop packaging after a mobile-only PR.

Squash merges, rebase merges and direct pushes run every applicable check. So does a merge more than seven days after the PR run, because the artifact naming the tested commit has expired. To force every check on `main`, dispatch **Validate** with the **all** scope. The release workflow only accepts the push run.

The Android and iOS jobs each build the Release configuration, which is the one that ships. They also check the mobile configuration and run the native transport tests.

## Local checks

Run `node scripts/install-pre-push.cjs` once per clone. It leaves existing hooks and custom hook paths untouched. The hook checks whitespace on pushed branch diffs. For the checked-out revision it also runs scoped lint and type checks against the current worktree, plus workflow policy checks when relevant. Commit or set aside unrelated edits for an accurate result. Tags and deletions do not run these checks.

## Reproducing a desktop test failure

Use the shard number and run ID from the log. After installing dependencies and FFmpeg, run:

```sh
pnpm --filter loom-media-server-desktop run pretest
pnpm --filter @loom-media-server/stremio-adapter build
node scripts/run-desktop-tests.cjs --shard 1/2 --seed 123456 --concurrency 4
```

Each file runs in an isolated process. The seed controls file order. The runner discovers new files on every run. To refresh the baseline from a complete passing run, use `node scripts/run-desktop-tests.cjs --write-timings scripts/desktop-test-timings.json`. Review changes before committing. The initial timings were recorded on macOS arm64.

## Timing reports

**CI performance trends** runs on Mondays and on demand. It samples the last 60 completed Validate runs. It retries GitHub server errors, then skips a run it still cannot read and adds a warning. First-attempt feedback and job timings show how the checks performed. Time to green starts at the original run creation and includes waits between attempts. The report lists cancellations separately, links to affected jobs and warns when GitHub reports a runner acquisition failure or a job waits at least ten minutes.

A median increase above 30% and at least 15 seconds over the preceding 10 to 20 observations adds a warning for the last five samples. Timing warnings leave correctness checks unchanged.

## Build caches

Ubuntu test jobs verify SHA-256 hashes for FFmpeg and FFprobe before use. The desktop shards pass both tools to the real media scanner integration test. The Rust job checks the Cargo audit archive against its pinned hash and reads fresh advisories. To update these tools, check the upstream release digests and update `scripts/ci-tools.sh`. The script hash invalidates the cache. These Linux test tools stay out of the app.

The package jobs cache electron-builder tools separately by runner and lockfile. Unsigned jobs cache scanner binaries by source tree, build script, Rust configuration, runner image and architecture. They verify each binary against its checksum and run the packaged scanner protocol checks. Signed releases still build with Cargo. The macOS bridge cache includes compiler and SDK identity. Downloaded native runtime archives retain their checksum checks. Gradle and CocoaPods caches hold dependencies, and the mobile workflows regenerate and compile native projects.
