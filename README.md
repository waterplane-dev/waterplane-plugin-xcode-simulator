# Xcode simulator

This puts a picture of a booted iPhone, iPad or Apple Watch simulator's screen on a repo's card on waterplane's Home screen. Under the picture it says which simulator it is, its runtime (iOS, iPadOS, watchOS and version), how long it has been booted and which of your sessions is using it. When two or more are booted (an iPhone and its Watch, say), a row of their names sits above the picture: tap one to show it. It never sends input, and it never boots a simulator: with none booted the tile just says so. It has one button: **Shut down this simulator**. The picture is the simulator's own screenshot (`xcrun simctl io <udid> screenshot`), never a grab of your desktop screen. Each picture is taken in a folder of its own inside this plugin's folder and removed as soon as it is read; nothing is kept and nothing goes into a repo.

Needs a Mac with Xcode (`xcrun simctl`). Nothing else.

## Where to find it
- **Repo card on Home** — a tile called "Xcode simulator", on the cards of the repos you switch it on for: in this plugin's card in Settings › Plugins, or in the repo's ⋯ › set up this repo › Simulators. Off for every repo until you do. Tap the picture to enlarge it, use its refresh button, or switch on the tile's 2-second auto-update.
- **The enlarged picture, and Settings, Plugins, Xcode simulator** — the **Shut down this simulator** button. The first tap asks "Shut down the simulator shown? Unsaved app state is lost."; a second tap shuts it down. It answers in words.
- **Settings, Plugins, Xcode simulator** — the status line says which simulator is shown, or that none is booted or simctl did not answer.

## Settings
- **xcrun program** — optional. Empty = `/usr/bin/xcrun`, which uses the Xcode chosen with `xcode-select`.
- **Simulator** — optional. A UDID from `xcrun simctl list devices`. Empty = the first booted one. One picked on the tile wins while it is booted; the pick is kept in this plugin's folder (`chosen.json`).

## For developers

- `simulator.mjs` — `parseBooted`, `runtimeName`, `bootedSeconds`, `deviceUsers`, `readTile`, `shutdownShown`. A reading runs `xcrun simctl list devices booted -j`, `xcrun simctl io <udid> screenshot --type=png <file>`, `sips -Z 800` to JPEG 70, and `ps` twice (all `execFile`, 4 s timeout each, bounded output).
- "Running for" is the elapsed time of the one `launchd_sim` whose command line holds the UDID; no single match leaves the line out.
- Users (plugin API 2.15): a command line holding the UDID (`xcodebuild -destination id=…`, `simctl launch <udid>`, `flutter run -d <udid>`); `name=<name>` in an `xcodebuild` destination when no other booted simulator has that name; `simctl <verb> booted` only when this is the only booted simulator. Never the simulator's own processes (they run from its device folder), never this plugin's own calls.
- The button (`shutdown`, global, also in the tile's `actions`) runs `xcrun simctl shutdown <udid>` on the simulator the last reading showed. UDIDs are never reused, so no further identity check is needed beyond "still booted". It is a person's tap only: `api.on("action")`, no `api.handle`, route, hook or `answers`, so an agent cannot reach it.
- `apiVersion` stays 2.13 so a 2.13 host loads it; choices (2.14), users and the two-tap confirm (2.15) are ignored by older hosts.

Install: add this directory to `~/.config/waterplane/plugin-paths.json`, then restart waterplane (`npm run restart` in its checkout). Test: `npm test` (the manifest check needs a built waterplane checkout next to this one, or `WATERPLANE_REPO` pointing at it; without it that test skips).
